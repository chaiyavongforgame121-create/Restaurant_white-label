// insights-report's decisions (docs/phase2/wave4-insights.md §4.2-§4.5): what the AI is asked, what of
// its answer is kept, what a call costs, and when a report goes out with numbers only.
//
// Pure, imports nothing: apps/admin/src/lib/insights-report-edge.test.ts loads it in Node.
//
// PII boundary: the prompt is built from fixed lists of keys (METRIC_KINDS, NAME_KEYS, the enums below).
// Anything else in the payload, ids included, never reaches the AI.

export const MODEL = 'claude-haiku-5-5';
export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';

const LOCALES = ['en', 'es', 'vi', 'th'] as const;
type Locale = (typeof LOCALES)[number];

export type MetricKind = 'money' | 'count' | 'pct' | 'minutes';

/** Every key private.insights_metrics can put in metrics.m, and how the page formats it. */
export const METRIC_KINDS: Record<string, MetricKind> = {
  net_sales: 'money',
  gross_sales: 'money',
  discounts: 'money',
  refunds: 'money',
  orders: 'count',
  avg_order: 'money',
  cancelled: 'count',
  cancel_rate: 'pct',
  customers: 'count',
  new_customers: 'count',
  returning_customers: 'count',
  guest_orders: 'count',
  ch_delivery: 'count',
  ch_pickup: 'count',
  ch_dine_in: 'count',
  src_online: 'count',
  src_counter: 'count',
  dp_morning: 'money',
  dp_lunch: 'money',
  dp_afternoon: 'money',
  dp_dinner: 'money',
  dp_late: 'money',
  promo_orders: 'count',
  promo_discount: 'money',
  promo_sales: 'money',
  deliveries: 'count',
  avg_delivery_min: 'minutes',
  link_clicks: 'count',
  link_orders: 'count',
  link_sales: 'money',
  item1_sales: 'money',
  item1_qty: 'count',
  item2_sales: 'money',
  item2_qty: 'count',
  item3_sales: 'money',
  item3_qty: 'count',
  item4_sales: 'money',
  item4_qty: 'count',
  item5_sales: 'money',
  item5_qty: 'count',
  riser1_sales: 'money',
  faller1_sales: 'money',
  promo1_orders: 'count',
  promo1_sales: 'money',
  promo2_orders: 'count',
  promo2_sales: 'money',
  promo3_orders: 'count',
  promo3_sales: 'money',
};

const ITEM_KEYS = ['item1', 'item2', 'item3', 'item4', 'item5', 'riser1', 'faller1'] as const;

export const NAME_KEYS = [
  ...ITEM_KEYS,
  'promo1',
  'promo2',
  'promo3',
  'best_day',
  'peak_hour',
  'slow_dp',
  'link_top_channel',
] as const;

const KIND_MEANINGS = {
  promo_percent: 'a promo code with a percent discount',
  free_delivery: 'a promo code for free delivery',
  happy_hour: 'a percent discount at the slowest time of day, Monday to Thursday',
  tracked_link_post: 'a post on one channel with a link that counts its clicks and orders',
  feature_item: 'put one dish in front of customers',
  price_review: 'look again at a price',
  slow_hours_review: 'look at opening hours, staff or offers in the slowest hours',
  reengage_customers: 'invite past customers back',
} as const;
export type ActionKind = keyof typeof KIND_MEANINGS;
export const ACTION_KINDS = Object.keys(KIND_MEANINGS) as ActionKind[];

/** The kinds draft_insight_action can turn into a promo, a happy hour or a link. */
export const DRAFTABLE: readonly ActionKind[] = ['promo_percent', 'free_delivery', 'happy_hour', 'tracked_link_post'];

/** The figures an action may be judged by in the next report. */
export const ACTION_METRICS = [
  'net_sales',
  'orders',
  'avg_order',
  'new_customers',
  'returning_customers',
  'cancel_rate',
  'avg_delivery_min',
  'promo_orders',
  'link_orders',
  'ch_delivery',
  'ch_pickup',
  'dp_morning',
  'dp_lunch',
  'dp_afternoon',
  'dp_dinner',
  'dp_late',
] as const;

/** marketing_links_channel_check (20261218110000). */
export const LINK_CHANNELS = [
  'instagram',
  'facebook',
  'tiktok',
  'google',
  'youtube',
  'x',
  'email',
  'sms',
  'print',
  'other',
] as const;

const VERDICTS = ['improved', 'flat', 'worse', 'unknown'] as const;

/** {{key}}, {{key.prev}}, {{key.ly}}, {{key.change}}, {{key.ly_change}}. The page fills them by the same rule. */
export const PLACEHOLDER_RE = /\{\{([a-z0-9_]+)(?:\.(prev|ly|change|ly_change))?\}\}/g;

export type LangText = Record<string, string>;

/** private.insights_payload (20261223140000), the fields read here. */
export interface InsightPayload {
  report_id: string;
  period_kind: string;
  period_start: string;
  period_end: string;
  metrics: { m: Record<string, unknown>; names: Record<string, unknown> };
  langs: string[];
  thin: boolean;
  ai_allowed: boolean;
  kinds: string[];
  dismissed_kinds: string[];
  outcomes: { kind: string; metric: string; verdict: string }[];
}

export interface ReportText {
  langs: string[];
  headline: LangText;
  went_well: LangText[];
  watch: LangText[];
}

export interface ReportAction {
  kind: ActionKind;
  metric: string;
  params: { percent?: number; channel?: string; item?: string };
  text: { title: LangText; why: LangText };
}

export type NumbersReason = 'thin_data' | 'ai_cap' | 'ai_failed' | 'ai_refused' | 'ai_invalid';

/** What public.insights_complete stores. */
export interface ReportResult {
  status: 'ready' | 'numbers_only';
  ai_calls: number;
  ai_mode?: 'ai' | 'stub';
  numbers_reason?: NumbersReason;
  ai?: ReportText;
  actions?: ReportAction[];
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  error?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => (list as readonly unknown[]).includes(v);

/** The languages to write, English always among them. */
function reportLangs(langs: readonly string[]): Locale[] {
  return LOCALES.filter((l) => l === 'en' || langs.includes(l));
}

/** The figures the AI may see and refer to: the catalog's keys, each value a number or null. */
function figures(payload: InsightPayload): Record<string, (number | null)[]> {
  const out: Record<string, (number | null)[]> = {};
  for (const key of Object.keys(METRIC_KINDS)) {
    const row = Object.hasOwn(payload.metrics.m, key) ? payload.metrics.m[key] : undefined;
    if (Array.isArray(row)) {
      out[key] = [0, 1, 2, 3, 4].map((i) => (typeof row[i] === 'number' && Number.isFinite(row[i]) ? row[i] : null));
    }
  }
  return out;
}

/** Dish names, promo codes, days, hours and channels, from the fixed list of slots. */
function nameSlots(payload: InsightPayload): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const key of NAME_KEYS) {
    const v = Object.hasOwn(payload.metrics.names, key) ? payload.metrics.names[key] : undefined;
    if (typeof v === 'string' || typeof v === 'number') out[key] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

/** No numeric, length or array-size keywords: structured outputs refuse them, validateAi sets the limits. */
export function aiSchema(langs: readonly string[]) {
  const wanted = reportLangs(langs);
  const text = {
    type: 'object',
    additionalProperties: false,
    required: wanted,
    properties: Object.fromEntries(wanted.map((l) => [l, { type: 'string' }])),
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['headline', 'went_well', 'watch', 'actions'],
    properties: {
      headline: text,
      went_well: { type: 'array', items: text },
      watch: { type: 'array', items: text },
      actions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'metric', 'percent', 'channel', 'item', 'title', 'why'],
          properties: {
            kind: { type: 'string', enum: ACTION_KINDS },
            metric: { type: 'string', enum: ACTION_METRICS },
            percent: { type: 'integer' },
            channel: { type: 'string', enum: ['none', ...LINK_CHANNELS] },
            item: { type: 'string', enum: ['none', ...ITEM_KEYS] },
            title: text,
            why: text,
          },
        },
      },
    },
  };
}

export const SYSTEM_PROMPT = `You are the marketing analyst of one US restaurant branch. You get this period's figures next to the previous
period and, when there is one, the same period last year. Write short, plain advice for the owner.

Rules:
- Never write a digit. Refer to figures only with placeholders: {{key}} for this period, {{key.prev}}, {{key.ly}},
  {{key.change}} (percent vs previous) and {{key.ly_change}}. Use only keys listed in METRICS.
- Name dishes, promo codes, days and hours only with the NAMES placeholders, e.g. {{item1}}, {{promo1}},
  {{best_day}}, {{peak_hour}}, {{slow_dp}}. Use only names listed.
- Write every text field in each requested language, the same meaning in each, natural for a restaurant owner.
- headline: one sentence. went_well and watch: up to three items each, each under 25 words.
- actions: one to three, chosen from the kinds given. Suggest actions whether sales went up or down: when up, how to
  keep it; when down, how to recover. Do not repeat a kind listed under DISMISSED. If RESULTS lists an earlier
  action, say in went_well or watch whether it helped.
- percent is the discount for promo_percent or happy_hour (between 5 and 30), else 0. channel is set only for
  tracked_link_post, item only for feature_item; otherwise "none".
- You see only totals. There is no information about individual customers; do not ask for it or invent it.`;

export function userPrompt(payload: InsightPayload, retryReason?: string): string {
  const metrics = Object.entries(figures(payload)).map(([key, row]) => `${key}: ${JSON.stringify(row)}`);
  // JSON.stringify keeps a dish name on its own line, whatever is typed in it.
  const names = Object.entries(nameSlots(payload)).map(([key, v]) => `${key}: ${JSON.stringify(v)}`);
  const results = payload.outcomes
    .filter((o) => oneOf(ACTION_KINDS, o.kind) && Object.hasOwn(METRIC_KINDS, o.metric) && oneOf(VERDICTS, o.verdict))
    .map((o) => `${o.kind}, judged by ${o.metric}: ${o.verdict}`);
  const dismissed = ACTION_KINDS.filter((k) => payload.dismissed_kinds.includes(k));
  const kinds = ACTION_KINDS.filter((k) => payload.kinds.includes(k)).map((k) => `${k}: ${KIND_MEANINGS[k]}`);

  const section = (title: string, lines: string[]) => `${title}\n${lines.length ? lines.join('\n') : 'none'}`;
  return [
    `LANGUAGES: ${reportLangs(payload.langs).join(', ')}`,
    `PERIOD: one ${payload.period_kind === 'month' ? 'month' : 'week'}, ${payload.period_start} to ${payload.period_end}`,
    section(
      'METRICS (key: [this period, previous, last year, change %, change % vs last year]; null = no figure, do not refer to it;' +
        ' ch_ = orders by channel, src_ = orders placed online or at the counter, dp_ = sales by time of day)',
      metrics,
    ),
    section('NAMES (best_day: 1 = Monday; peak_hour: 0-23; slow_dp: the time of day that sells least)', names),
    section('RESULTS', results),
    section('DISMISSED', dismissed),
    section('KINDS', kinds),
    ...(retryReason ? [`PREVIOUS ANSWER WAS REJECTED: ${retryReason}. Follow the rules.`] : []),
  ].join('\n\n');
}

export function anthropicBody(payload: InsightPayload, retryReason?: string) {
  return {
    model: MODEL,
    max_tokens: 8000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: aiSchema(payload.langs) } },
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userPrompt(payload, retryReason) }],
  };
}

// ---------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------

export type AnthropicRead =
  | { kind: 'ok'; json: unknown; usage: unknown }
  | { kind: 'refusal' }
  | { kind: 'truncated' }
  | { kind: 'bad' };

/** The first text block after any thinking blocks (import-menu/extract.ts has the same reader). */
export function readAnthropicMessage(body: unknown): AnthropicRead {
  if (!isObj(body)) return { kind: 'bad' };
  if (body.stop_reason === 'refusal') return { kind: 'refusal' };
  if (body.stop_reason === 'max_tokens' || body.stop_reason === 'model_context_window_exceeded') {
    return { kind: 'truncated' };
  }
  const text = (Array.isArray(body.content) ? body.content : []).find(
    (b) => isObj(b) && b.type === 'text' && typeof b.text === 'string',
  );
  if (!text) return { kind: 'bad' };
  try {
    return { kind: 'ok', json: JSON.parse(text.text), usage: body.usage };
  } catch {
    return { kind: 'bad' };
  }
}

const tokenCount = (u: Obj, key: string): number => {
  const v = u[key];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
};

/** Prompt tokens as billed: uncached, cache writes and cache reads. */
const promptTokens = (u: Obj): number =>
  tokenCount(u, 'input_tokens') + tokenCount(u, 'cache_creation_input_tokens') + tokenCount(u, 'cache_read_input_tokens');

const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** Haiku 5.5's two price cards, chosen by prompt length. Any other model is null. */
export function costUsd(model: string, usage: unknown): number | null {
  if (model !== 'claude-haiku-5-5' || !isObj(usage)) return null;
  const input = promptTokens(usage);
  const output = tokenCount(usage, 'output_tokens');
  return micro(input <= 100_000 ? (input * 0.1 + output * 0.5) / 1e6 : (input * 0.5 + output * 2.5) / 1e6);
}

/** What is wrong with one text, or null. */
function textProblem(text: string, m: Obj, names: Obj): string | null {
  if (!text) return 'is missing';
  if (text.length > 400) return 'is longer than 400 characters';
  for (const [, key = '', suffix] of text.matchAll(PLACEHOLDER_RE)) {
    if (Object.hasOwn(m, key)) continue;
    if (!Object.hasOwn(names, key)) return `uses the unknown key ${key}`;
    if (suffix) return `uses .${suffix} on the name ${key}`;
  }
  const words = text.replace(PLACEHOLDER_RE, '');
  // Any script's digits, Thai ones included.
  if (/\p{Nd}/u.test(words)) return 'contains a digit';
  // The page would print these as typed.
  if (/[{}]/.test(words)) return 'has a placeholder in the wrong form';
  return null;
}

function defaultMetric(kind: ActionKind, names: Obj): string {
  switch (kind) {
    case 'promo_percent':
    case 'free_delivery':
      return 'promo_orders';
    case 'tracked_link_post':
      return 'link_orders';
    case 'happy_hour':
      return `dp_${names.slow_dp}`;
    default:
      return 'net_sales';
  }
}

export type Validated = { ok: true; ai: ReportText; actions: ReportAction[] } | { ok: false; reason: string };

/** Refuses an answer the page could not show truthfully; otherwise trims it to what the page needs. */
export function validateAi(json: unknown, payload: InsightPayload): Validated {
  if (!isObj(json)) return { ok: false, reason: 'the answer is not an object' };
  const { went_well: wentWell, watch, actions: given } = json;
  if (!Array.isArray(wentWell) || !Array.isArray(watch) || !Array.isArray(given)) {
    return { ok: false, reason: 'went_well, watch and actions must be lists' };
  }
  const langs = reportLangs(payload.langs);
  const m = figures(payload);
  const names = nameSlots(payload);

  const problems: string[] = [];
  const readText = (v: unknown, at: string): LangText =>
    Object.fromEntries(
      langs.map((lang) => {
        const raw = isObj(v) ? v[lang] : undefined;
        const text = typeof raw === 'string' ? raw.trim() : '';
        const problem = textProblem(text, m, names);
        if (problem) problems.push(`${at}.${lang} ${problem}`);
        return [lang, text];
      }),
    );

  const ai: ReportText = {
    langs,
    headline: readText(json.headline, 'headline'),
    went_well: wentWell.map((t, i) => readText(t, `went_well[${i}]`)).slice(0, 3),
    watch: watch.map((t, i) => readText(t, `watch[${i}]`)).slice(0, 3),
  };

  const actions: ReportAction[] = [];
  given.forEach((a: unknown, i) => {
    if (!isObj(a)) {
      problems.push(`actions[${i}] is not an object`);
      return;
    }
    const text = { title: readText(a.title, `actions[${i}].title`), why: readText(a.why, `actions[${i}].why`) };
    const { kind, metric, percent, channel, item } = a;
    if (!oneOf(ACTION_KINDS, kind) || !payload.kinds.includes(kind) || payload.dismissed_kinds.includes(kind)) return;

    const params: ReportAction['params'] = {};
    if (kind === 'promo_percent' || kind === 'happy_hour') {
      params.percent = Math.min(30, Math.max(5, typeof percent === 'number' ? Math.round(percent) : 5));
    } else if (kind === 'tracked_link_post') {
      params.channel = oneOf(LINK_CHANNELS, channel) ? channel : 'instagram';
    } else if (kind === 'feature_item') {
      if (!oneOf(ITEM_KEYS, item) || !Object.hasOwn(names, item)) return;
      params.item = item;
    }

    const wanted = [metric, defaultMetric(kind, names)].find((k) => oneOf(ACTION_METRICS, k) && Object.hasOwn(m, k));
    actions.push({ kind, metric: (wanted as string | undefined) ?? 'net_sales', params, text });
  });

  if (problems.length) return { ok: false, reason: problems.slice(0, 5).join('; ') };
  return { ok: true, ai, actions: actions.slice(0, 3) };
}

export function numbersOnly(reason: NumbersReason, aiCalls = 0): ReportResult {
  return { status: 'numbers_only', numbers_reason: reason, ai_calls: aiCalls };
}

const STUB_TEXT: Record<'headline' | 'wentWell' | 'title' | 'why', Record<Locale, string>> = {
  headline: {
    en: 'Net sales were {{net_sales}} from {{orders}} orders.',
    es: 'Las ventas netas fueron {{net_sales}} con {{orders}} pedidos.',
    vi: 'Doanh thu thuần là {{net_sales}} từ {{orders}} đơn hàng.',
    th: 'ยอดขายสุทธิ {{net_sales}} จาก {{orders}} ออเดอร์',
  },
  wentWell: {
    en: 'Net sales changed by {{net_sales.change}} compared with the previous period.',
    es: 'Las ventas netas cambiaron {{net_sales.change}} frente al periodo anterior.',
    vi: 'Doanh thu thuần thay đổi {{net_sales.change}} so với kỳ trước.',
    th: 'ยอดขายสุทธิเปลี่ยนไป {{net_sales.change}} เมื่อเทียบกับช่วงก่อน',
  },
  title: {
    en: 'Post on Instagram with a tracked link',
    es: 'Publica en Instagram con un enlace con seguimiento',
    vi: 'Đăng bài trên Instagram kèm liên kết theo dõi',
    th: 'โพสต์ลง Instagram พร้อมลิงก์ติดตาม',
  },
  why: {
    en: 'The next report shows how many orders the post brought in.',
    es: 'El próximo informe muestra cuántos pedidos trajo la publicación.',
    vi: 'Báo cáo sau sẽ cho biết bài đăng mang về bao nhiêu đơn.',
    th: 'รายงานฉบับหน้าจะบอกว่าโพสต์นี้พาออเดอร์เข้ามากี่รายการ',
  },
};

/** The sample answer used without an API key. It goes through validateAi like a real one. */
export function STUB_REPLY(langs: readonly string[]) {
  const wanted = reportLangs(langs);
  const text = (key: keyof typeof STUB_TEXT): LangText => Object.fromEntries(wanted.map((l) => [l, STUB_TEXT[key][l]]));
  return {
    headline: text('headline'),
    went_well: [text('wentWell')],
    watch: [],
    actions: [
      {
        kind: 'tracked_link_post',
        metric: 'link_orders',
        percent: 0,
        channel: 'instagram',
        item: 'none',
        title: text('title'),
        why: text('why'),
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// One report
// ---------------------------------------------------------------------------------------------

/** One call to Anthropic. `status` null: no answer (network, timeout). */
export interface AnthropicAnswer {
  status: number | null;
  body: unknown;
}

/**
 * Writes one report: at most two AI calls, then numbers only. `call` null is stub mode (no API key).
 * Tokens and cost cover every billed call, also when the text is not used.
 */
export async function runReport(
  payload: InsightPayload,
  call: ((body: unknown) => Promise<AnthropicAnswer>) | null,
  wait: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<ReportResult> {
  if (payload.thin) return numbersOnly('thin_data');
  if (!payload.ai_allowed) return numbersOnly('ai_cap');

  if (!call) {
    const stub = validateAi(STUB_REPLY(payload.langs), payload);
    if (!stub.ok) return { ...numbersOnly('ai_invalid'), error: stub.reason };
    return { status: 'ready', ai_calls: 0, ai_mode: 'stub', model: 'stub', cost_usd: 0, ai: stub.ai, actions: stub.actions };
  }

  let calls = 0;
  const billed = { model: MODEL, tokens_in: 0, tokens_out: 0, cost_usd: 0 };
  const giveUp = (reason: NumbersReason, error: string): ReportResult => ({
    ...numbersOnly(reason, calls),
    ...billed,
    error: error.slice(0, 300),
  });

  let retryReason: string | undefined;
  for (;;) {
    const answer = await call(anthropicBody(payload, retryReason));
    calls += 1;
    const last = calls >= 2;
    if (isObj(answer.body) && isObj(answer.body.usage)) {
      const usage = answer.body.usage;
      billed.tokens_in += promptTokens(usage);
      billed.tokens_out += tokenCount(usage, 'output_tokens');
      billed.cost_usd = micro(billed.cost_usd + (costUsd(MODEL, usage) ?? 0));
    }

    const { status } = answer;
    if (status === null || status < 200 || status >= 300) {
      const error = status === null ? 'no answer' : `http ${status}`;
      // Any other 4xx is our key, model or request: asking again gets the same answer.
      const passing = status === null || status === 408 || status === 429 || status >= 500;
      if (last || !passing) return giveUp('ai_failed', error);
      await wait(2000);
      continue;
    }

    const read = readAnthropicMessage(answer.body);
    if (read.kind === 'refusal') return giveUp('ai_refused', 'refusal');
    if (read.kind !== 'ok') {
      if (last) return giveUp('ai_failed', read.kind);
      continue;
    }

    const valid = validateAi(read.json, payload);
    if (valid.ok) return { status: 'ready', ai_calls: calls, ai_mode: 'ai', ...billed, ai: valid.ai, actions: valid.actions };
    if (last) return giveUp('ai_invalid', valid.reason);
    retryReason = valid.reason;
  }
}

/** The answer to a failed insights_ask_again: its error codes, and PostgREST's 401 for a bad token. */
export function askAgainError(error: { code?: string; message?: string }, httpStatus: number): { status: number; error: string } {
  if (httpStatus === 401) return { status: 401, error: 'auth_required' };
  if (error.code === '42501') return { status: 403, error: 'not_authorized' };
  if (error.code === 'P0002') return { status: 404, error: 'not_found' };
  if (error.code === 'P0001') {
    switch (error.message) {
      case 'feature_off':
        return { status: 403, error: 'feature_off' };
      case 'not_ready':
        return { status: 409, error: 'not_ready' };
      case 'thin_data':
        return { status: 422, error: 'thin_data' };
      case 'regen_cap':
      case 'ai_cap':
        return { status: 429, error: error.message };
    }
  }
  return { status: 500, error: 'failed' };
}

/** Constant-time compare for the tick's x-worker-secret (group-orders has the same one). */
export function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
