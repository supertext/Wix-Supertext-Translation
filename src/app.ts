import { createVerify } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { verifyInstance, type AppInstance } from './auth/instance.js';
import { serverApiKey, type Config } from './config.js';
import { errorInfo, LocalizedError, type ErrorInfo } from './i18n/error.js';
import { resolveLocale, translator, type Translator } from './i18n/index.js';
import { Reporting } from './reporting.js';
import { createSupertextClient, effectiveReviewUrl, type ApiKeyCheck } from './supertext/index.js';
import type { SiteSettings, Store } from './store/store.js';
import { exportFile, importFile, refuseLargeUpload } from './translation/files.js';
import { startJob } from './translation/jobs.js';
import { sourceCodeOf, supportedSource, supportedTarget, targetCodeOf } from './translation/language-codes.js';
import { entityPage, siteLanguages, translatableSchemas, type SiteLanguages } from './translation/site.js';
import { ImportSummaryPanel } from './views/files.js';
import { JobPanel } from './views/job.js';
import { appUrl, KeyCheckMessage, type PageContext } from './views/layout.js';
import { SettingsPage } from './views/settings.js';
import { TranslatePage } from './views/translate.js';
import { WixClient } from './wix/client.js';

export interface AppDeps {
  config: Config;
  store: Store;
  /** Injected for tests. */
  fetch?: typeof fetch;
  /** Called with each job's completion promise (tests wait on it). */
  onJob?: (done: Promise<unknown>) => void;
  /** Version reports and the API key check (Commando Center); built from the config if not given. */
  reporting?: Reporting;
}

/**
 * Content-Security-Policy of every page: scripts, styles, fonts and images only from the app itself
 * (images also data:, for CSS icons). No inline scripts, no plugins, no other <base>, forms only to
 * the app, and frames only in Wix's dashboard (Wix shows dashboard pages in an iframe on these hosts).
 */
/** Where browsers report what the policy blocked: Supertext Plugin Health. */
/** RFC 9116 security contact (/.well-known/security.txt). */
export function securityTxt(appUrl: string): string {
  return [
    'Contact: https://github.com/Supertext/Wix-Supertext-Translation/security/advisories/new',
    'Contact: mailto:support@supertext.com',
    'Expires: 2027-11-28T00:00:00.000Z',
    'Preferred-Languages: en, de, fr, it',
    'Policy: https://github.com/Supertext/Wix-Supertext-Translation/blob/main/SECURITY.md',
    ...(appUrl ? [`Canonical: ${appUrl}/.well-known/security.txt`] : []),
    '',
  ].join('\n');
}

export const CSP_REPORT_URL = 'https://pluginhealth.supertext.com/api/v1/csp-report';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self' https://manage.wix.com https://*.wix.com https://*.wixstudio.com",
  // Violations go to Plugin Health's collector (CSP reports page; its developer guide → CSP reports).
  `report-uri ${CSP_REPORT_URL}`,
  'report-to csp',
].join('; ');
export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

export function createApp(deps: AppDeps) {
  const { config, store } = deps;
  const secure = config.appUrl.startsWith('https://');
  const app = new Hono();

  const wixFor = (instanceId: string) =>
    new WixClient({
      appId: config.wixAppId,
      appSecret: config.wixAppSecret,
      instanceId,
      apiBase: config.wixApiBase,
      fetch: deps.fetch,
    });
  /** '' = Translation review is off on this server (SUPERTEXT_REVIEW_URL=''). */
  const reviewUrl = effectiveReviewUrl(config.reviewUrl, config.supertextEndpoint);
  /**
   * Translations: directly to Supertext, or, for a language with *Translation review* on, through
   * the review service (same key, User-Agent and fetch). The key check, version reports and
   * translation files never use the review service.
   */
  const supertextFor = (settings: SiteSettings, review = false) =>
    createSupertextClient({
      apiKey: settings.apiKey || serverApiKey(config, settings.instanceId),
      endpoint: review && reviewUrl ? reviewUrl : config.supertextEndpoint,
      fetch: deps.fetch,
    });
  const hasKey = (settings: SiteSettings) => Boolean(settings.apiKey || serverApiKey(config, settings.instanceId));
  const reporting =
    deps.reporting ??
    new Reporting({
      config,
      store,
      siteInfo: (instanceId) => wixFor(instanceId).siteInfo(),
      fetch: deps.fetch,
      log: (message) => console.log(message),
    });

  app.use('*', async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    c.header('Reporting-Endpoints', `csp="${CSP_REPORT_URL}"`);
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    // The app needs no camera, microphone, location or other browser features.
    c.header('Permissions-Policy', PERMISSIONS_POLICY);
    // Browsers that saw the app over HTTPS never use plain HTTP for it again (for a year).
    if (secure) c.header('Strict-Transport-Security', 'max-age=31536000');
    // Pages show the site's live state: never from a cache (static files keep their own headers).
    if (!c.req.path.startsWith('/static/')) c.header('Cache-Control', 'no-cache, private');
  });

  app.get('/health', (c) => c.text('ok'));
  // Where to report a vulnerability (RFC 9116). Refresh Expires every year (the monthly security check reminds).
  app.get('/.well-known/security.txt', (c) =>
    c.text(securityTxt(config.appUrl), 200, { 'Cache-Control': 'public, max-age=86400' }),
  );

  /** The signed instance of a page request (query or form), or a "reload" page. */
  const pageAuth = (c: Context, signed: string | undefined): { instance: AppInstance; signed: string } | Response => {
    try {
      return { instance: verifyInstance(signed, config.wixAppSecret), signed: signed! };
    } catch (error) {
      console.warn('Supertext: rejected dashboard request:', (error as Error).message);
      const t = translator(resolveLocale(c.req.query('locale'), c.req.header('accept-language')));
      return c.html(`<!doctype html><meta charset="utf-8"><p>${t.t('error.session')}</p>`, 401);
    }
  };

  /** API calls carry the signed instance in a header. */
  const apiAuth = (c: Context): AppInstance | Response => {
    try {
      return verifyInstance(c.req.header('x-wix-instance'), config.wixAppSecret);
    } catch {
      return c.json({ error: { message: 'Invalid instance', code: 'session' } satisfies ErrorInfo }, 401);
    }
  };

  const localeOf = (c: Context, value?: string): Translator =>
    translator(resolveLocale(value ?? c.req.query('locale'), c.req.header('accept-language')));

  app.get('/', async (c) => {
    const auth = pageAuth(c, c.req.query('instance'));
    if (auth instanceof Response) return auth;
    const t = localeOf(c);
    console.log(`Supertext: translate page opened on instance ${auth.instance.instanceId}`);
    const ctx: PageContext = { t, instance: auth.signed, page: 'translate' };
    const settings = await store.getSettings(auth.instance.instanceId);
    reporting.inBackground(auth.instance.instanceId, 'onRequest');
    const wix = wixFor(auth.instance.instanceId);
    let languages: SiteLanguages | undefined;
    let schemas: Awaited<ReturnType<typeof translatableSchemas>> = [];
    let error: ErrorInfo | undefined;
    let entities;
    const cursor = c.req.query('cursor') || undefined;
    const requested = c.req.query('type');
    let schema;
    try {
      languages = await siteLanguages(wix);
      schemas = translatableSchemas(await wix.schemas());
      schema = schemas.find((candidate) => candidate.id === requested) ?? schemas[0];
      if (schema && languages.targets.length > 0) {
        entities = await entityPage(wix, schema, languages, cursor);
      }
    } catch (caught) {
      console.error('Supertext: could not load the translate page', caught);
      error = errorInfo(caught);
    }
    const job = await store.latestJob(auth.instance.instanceId);
    return c.html(
      page(TranslatePage({
        ctx,
        hasKey: hasKey(settings),
        languageCodes: settings.languageCodes,
        languages,
        schemas,
        schema,
        entities,
        cursor,
        job,
        error,
      })),
    );
  });

  app.post('/api/jobs', async (c) => {
    const instance = apiAuth(c);
    if (instance instanceof Response) return instance;
    const body = (await c.req.json().catch(() => ({}))) as {
      schemaId?: string;
      entityIds?: string[];
      locales?: string[];
      overwrite?: boolean;
    };
    const entityIds = (body.entityIds ?? []).filter((id) => typeof id === 'string' && id.length > 0);
    const locales = (body.locales ?? []).filter((id) => typeof id === 'string' && id.length > 0);
    if (!body.schemaId || entityIds.length === 0 || locales.length === 0) {
      return c.json({ error: { message: 'Select at least one item and one language.', code: 'select' } }, 400);
    }
    const settings = await store.getSettings(instance.instanceId);
    if (!hasKey(settings)) {
      return c.json({ error: errorInfo(new LocalizedError('No Supertext API key configured.', 'missing_api_key')) }, 400);
    }
    reporting.inBackground(instance.instanceId, 'onRequest');
    const { job, done } = await startJob(
      {
        store,
        wix: wixFor(instance.instanceId),
        supertext: supertextFor,
        onAuthenticationFailure: (status) => reporting.inBackground(instance.instanceId, 'authenticationFailed', status),
      },
      { instanceId: instance.instanceId, schemaId: body.schemaId, entityIds, locales, overwrite: Boolean(body.overwrite) },
    );
    deps.onJob?.(done);
    return c.json({ id: job.id });
  });

  app.get('/api/jobs/:id', async (c) => {
    const instance = apiAuth(c);
    if (instance instanceof Response) return instance;
    const job = await store.getJob(instance.instanceId, c.req.param('id'));
    if (!job) return c.json({ error: { message: 'Not found', code: 'notFound' } }, 404);
    const t = localeOf(c);
    let languages: SiteLanguages | undefined;
    try {
      languages = await siteLanguages(wixFor(instance.instanceId));
    } catch {
      // names fall back to locale IDs
    }
    const html = (await JobPanel({ t, job, languages })).toString();
    return c.json({ status: job.status, html });
  });

  /** *Export for translation*: one item, XLIFF (one or more languages) or HTML (one) → the file as a download. */
  app.post('/api/files/export', async (c) => {
    const instance = apiAuth(c);
    if (instance instanceof Response) return instance;
    const t = localeOf(c);
    const body = (await c.req.json().catch(() => ({}))) as { schemaId?: string; entityIds?: string[]; locales?: string[]; format?: string };
    try {
      const entityIds = (body.entityIds ?? []).filter((id) => typeof id === 'string' && id.length > 0);
      if (!body.schemaId || entityIds.length !== 1) {
        throw new LocalizedError('Select exactly one item to export.', 'file_select_one');
      }
      const settings = await store.getSettings(instance.instanceId);
      const file = await exportFile(wixFor(instance.instanceId), {
        schemaId: body.schemaId,
        entityId: entityIds[0],
        locales: (body.locales ?? []).filter((id) => typeof id === 'string'),
        format: body.format === 'html' ? 'html' : 'xliff',
        mapping: settings.languageCodes,
      });
      return c.body(file.content, 200, {
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename.replace(/[^\w.-]/g, '_')}"`,
        'Cache-Control': 'no-store',
      });
    } catch (error) {
      const info = errorInfo(error);
      return c.json({ error: info, text: t.error(info) }, 400);
    }
  });

  /** *Import translation*: one uploaded file (≤ 10 MB, parsed in memory, never stored) → written, summary HTML. */
  app.post('/api/files/import', async (c) => {
    const instance = apiAuth(c);
    if (instance instanceof Response) return instance;
    const t = localeOf(c);
    try {
      refuseLargeUpload(c.req.header('content-length'));
      const form = await c.req.parseBody();
      const file = form.file;
      if (!(file instanceof File) || file.size === 0) throw new LocalizedError('Choose a file.', 'file_choose');
      refuseLargeUpload(undefined, file);
      const settings = await store.getSettings(instance.instanceId);
      const summaries = await importFile(wixFor(instance.instanceId), await file.text(), {
        includeChanged: form.includeChanged === '1',
        overwrite: form.overwrite === '1',
        publish: settings.publish,
      });
      const html = (await ImportSummaryPanel({ t, summaries }).toString()).toString();
      return c.json({ summaries, html });
    } catch (error) {
      const info = errorInfo(error);
      return c.json({ error: info, text: t.error(info) }, 400);
    }
  });

  /** *Test connection*: the key typed into the field, else the saved key (then also the stored key check). */
  app.post('/api/test', async (c) => {
    const instance = apiAuth(c);
    if (instance instanceof Response) return instance;
    const t = localeOf(c);
    const body = (await c.req.json().catch(() => ({}))) as { apiKey?: string };
    const settings = await store.getSettings(instance.instanceId);
    const typed = body.apiKey?.trim() ?? '';
    let check: ApiKeyCheck | null = null;
    if (!typed) check = (await reporting.run(instance.instanceId, 'testConnection'))?.check ?? null;
    if (!check) {
      check = await createSupertextClient({
        apiKey: typed || reporting.apiKey(settings),
        endpoint: config.supertextEndpoint,
        fetch: deps.fetch,
      }).checkApiKey();
    }
    const html = (await KeyCheckMessage({ t, check }).toString()).toString();
    return c.json({ ok: check.status === 'ok', status: check.status, html });
  });

  app.get('/settings', async (c) => {
    const auth = pageAuth(c, c.req.query('instance'));
    if (auth instanceof Response) return auth;
    const t = localeOf(c);
    const settings = await store.getSettings(auth.instance.instanceId);
    reporting.inBackground(auth.instance.instanceId, 'onRequest');
    const keyCheck = await reporting.lastCheck(auth.instance.instanceId);
    let languages: SiteLanguages | undefined;
    let languagesError: ErrorInfo | undefined;
    try {
      languages = await siteLanguages(wixFor(auth.instance.instanceId));
    } catch (error) {
      languagesError = errorInfo(error);
    }
    return c.html(
      page(SettingsPage({
        ctx: { t, instance: auth.signed, page: 'settings' },
        settings,
        serverKey: Boolean(serverApiKey(config, settings.instanceId)),
        reviewAvailable: Boolean(reviewUrl),
        languages,
        languagesError,
        keyCheck,
        reports: { enabled: reporting.enabled(settings), forced: reporting.forcedByServer },
        saved: c.req.query('saved') === '1',
        invalidCodes: c.req.query('invalid') || undefined,
        configResult: (['sent', 'off', 'failed'] as const).find((r) => r === c.req.query('config')),
      })),
    );
  });

  app.post('/settings', async (c) => {
    const form = await c.req.parseBody();
    const signed = String(form.instance ?? '');
    const auth = pageAuth(c, signed);
    if (auth instanceof Response) return auth;
    const t = localeOf(c, String(form.locale ?? ''));
    const settings = await store.getSettings(auth.instance.instanceId);
    const apiKey = String(form.apiKey ?? '').trim();
    if (form.removeKey === '1') settings.apiKey = '';
    if (apiKey) settings.apiKey = apiKey;
    const tone = String(form.tone ?? 'default');
    settings.tone = tone === 'more' || tone === 'less' ? tone : 'default';
    settings.publish = form.publish === '1';
    // The checkbox is disabled (not sent) while SUPERTEXT_VERSION_REPORTS decides for all sites.
    if (!reporting.forcedByServer) settings.versionReports = form.versionReports === '1';
    // Language mapping: `target:<locale>` for the site's other languages, `source:<locale>` for its main one.
    // Only codes Supertext offers are stored (in their exact form); empty = the locale's own code, if Supertext has it.
    const invalid: string[] = [];
    const codes: Record<string, string> = {};
    for (const [name, value] of Object.entries(form)) {
      const field = /^(target|source):(.+)$/.exec(name);
      if (!field) continue;
      const code = String(value).trim();
      if (!code) continue;
      const supported = field[1] === 'source' ? supportedSource(code) : supportedTarget(code);
      if (supported) codes[field[2]] = supported;
      else invalid.push(code);
    }
    settings.languageCodes = codes;
    // *Translation review* per target language (`review:<locale>`). While the server has review off,
    // the checkboxes are disabled (not sent): keep the saved choice.
    if (reviewUrl) {
      settings.reviewLocales = Object.keys(form)
        .map((name) => /^review:(.+)$/.exec(name)?.[1])
        .filter((locale): locale is string => Boolean(locale) && form[`review:${locale}`] === '1');
    }
    await store.saveSettings(settings);
    // The automatic API key check and the settings_saved report; never fails the save.
    await reporting.run(auth.instance.instanceId, 'afterSettingsSaved');
    const ctx: PageContext = { t, instance: signed, page: 'settings' };
    return c.redirect(appUrl(ctx, '/settings', { saved: '1', invalid: invalid.join(', ') || undefined }), 303);
  });

  // "Send configuration to Supertext": the site's languages with their Supertext codes, for Supertext support.
  app.post('/settings/configuration', async (c) => {
    const form = await c.req.parseBody();
    const signed = String(form.instance ?? '');
    const auth = pageAuth(c, signed);
    if (auth instanceof Response) return auth;
    const t = localeOf(c, String(form.locale ?? ''));
    const instanceId = auth.instance.instanceId;
    const settings = await store.getSettings(instanceId);
    let outcome: 'sent' | 'off' | 'failed' = 'off';
    if (reporting.enabled(settings)) {
      outcome = 'failed';
      try {
        const languages = await siteLanguages(wixFor(instanceId));
        const mapping = [
          { code: languages.primary.id, supertext: sourceCodeOf(languages.primary.id, settings.languageCodes) },
          ...languages.targets.map((locale) => ({ code: locale.id, supertext: targetCodeOf(locale.id, settings.languageCodes) })),
        ];
        const result = await reporting.sendConfiguration(instanceId, mapping);
        if (result?.sent) outcome = 'sent';
      } catch {
        // The site's languages couldn't be read: nothing sent.
      }
    }
    const ctx: PageContext = { t, instance: signed, page: 'settings' };
    return c.redirect(appUrl(ctx, '/settings', { config: outcome }), 303);
  });

  /** Wix webhooks: forget a site's settings when the app is removed. */
  app.post('/webhooks', async (c) => {
    const body = await c.req.text();
    if (!config.wixPublicKey) return c.text('ignored');
    const event = verifyWebhook(body, config.wixPublicKey);
    if (!event) return c.text('invalid', 401);
    if (event.eventType === 'AppRemoved' && event.instanceId) {
      await store.deleteSite(event.instanceId);
      console.log(`Supertext: app removed from instance ${event.instanceId}; settings deleted.`);
    }
    return c.text('ok');
  });

  return app;
}

/** A full HTML page from a JSX element. */
async function page(element: { toString(): string | Promise<string> }): Promise<string> {
  return `<!doctype html>\n${await element.toString()}`;
}

/** Wix sends webhooks as an RS256 JWT; its `data` claim is JSON with eventType and instanceId. */
export function verifyWebhook(jwt: string, publicKey: string): { eventType?: string; instanceId?: string } | undefined {
  const [header, payload, signature] = jwt.trim().split('.');
  if (!header || !payload || !signature) return undefined;
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  if (!verifier.verify(publicKey, Buffer.from(signature, 'base64url'))) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { data?: string };
    const outer = JSON.parse(claims.data ?? '{}') as { eventType?: string; instanceId?: string };
    return { eventType: outer.eventType, instanceId: outer.instanceId };
  } catch {
    return undefined;
  }
}
