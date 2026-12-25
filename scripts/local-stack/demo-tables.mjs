// What pull.mjs copies from live, and nothing else. A table that is not here is never read.
// `blank` replaces columns before they leave live: ids of real people, Stripe ids, tokens, payout details.
import { RESTAURANT, USERS } from './config.mjs';

const mine = `t.restaurant_id = '${RESTAURANT}'`;
const branch = `t.branch_id in (select id from public.branches where restaurant_id = '${RESTAURANT}')`;
const inItem = `t.menu_item_id in (select id from public.menu_items where branch_id in (select id from public.branches where restaurant_id = '${RESTAURANT}'))`;
const inGroup = `in (select id from public.modifier_groups where branch_id in (select id from public.branches where restaurant_id = '${RESTAURANT}'))`;

export const TABLES = [
  // The platform's own reference data: the same for every restaurant, the code reads it everywhere.
  { table: 'public.role_capabilities' },                                          // who may do what
  { table: 'public.billing_products', blank: { stripe_price_id: 'null' } },       // the plan and the add-ons, with prices
  { table: 'public.subscription_plans', blank: { stripe_price_id: 'null' } },     // the older plan list; get_branch_limits reads it
  { table: 'public.platform_settings', blank: { updated_by: 'null' } },           // penalties, tips, defaults, feature switches
  { table: 'storage.buckets', columns: 'id, name, public, file_size_limit, allowed_mime_types' },
  { table: 'supabase_migrations.schema_migrations', columns: 'version, name' },
  // The scheduled jobs. keep-warm calls the live address, so any job that names a supabase.co address stays behind.
  { table: 'cron.job', columns: 'jobname, schedule, command, active', where: `t.command not ilike '%supabase.co%'` },

  // The demo restaurant's own set-up, "Demo-FavorNoms". Hours and closures are not copied: seed.mjs keeps every branch
  // open all day. Staff, customers, drivers, orders, integrations, payout accounts and links are never copied.
  { table: 'public.restaurants', where: `t.id = '${RESTAURANT}'`,
    blank: { owner_user_id: `'${USERS.owner}'`, stripe_customer_id: 'null', custom_domain: 'null', franchise_group_id: 'null' } },
  { table: 'public.brands', where: mine },
  { table: 'public.branches', where: mine, blank: { custom_domain: 'null', settings: `t.settings - 'qr_transfer'` } }, // qr_transfer: a bank account's name and QR
  { table: 'public.branch_addons', where: branch },
  { table: 'public.branch_loyalty_settings', where: branch, blank: { updated_by: 'null' } },
  { table: 'public.storefront_versions', where: branch },
  { table: 'public.storefront_path_aliases', where: mine },
  { table: 'public.tax_invoice_sequence', where: branch, blank: { next_value: '1' } },
  { table: 'public.kitchen_stations', where: branch },
  { table: 'public.menu_categories', where: branch, blank: { import_job_id: 'null' } },
  { table: 'public.menu_items', where: branch, blank: { import_job_id: 'null' } },
  { table: 'public.modifier_groups', where: branch, blank: { import_job_id: 'null' } },
  { table: 'public.modifier_options', where: `t.group_id ${inGroup}` },
  { table: 'public.modifier_option_rules', where: `t.target_group_id ${inGroup}` },
  { table: 'public.menu_item_modifiers', where: inItem },
  { table: 'public.combo_sets', where: branch },
  { table: 'public.combo_items', where: inItem },
  { table: 'public.happy_hours', where: branch },
  { table: 'public.promos', where: branch, blank: { redemption_count: '0' } },
  { table: 'public.loyalty_rewards', where: mine },
  { table: 'public.tables', where: branch, blank: { qr_code_token: 'md5(t.id::text)' } }, // the printed QR codes keep working on live only
  { table: 'public.meal_plans', where: branch },
  { table: 'public.signage_playlists', where: branch },
  { table: 'public.signage_slides', where: branch },
  { table: 'public.peak_hour_bonuses', where: branch },
  { table: 'public.subscriptions', where: mine,
    blank: Object.fromEntries(['stripe_customer_id', 'stripe_subscription_id', 'payment_method_id', 'card_brand', 'card_last4', 'card_exp_month', 'card_exp_year'].map((c) => [c, 'null'])) },
  { table: 'public.subscription_items', where: `t.subscription_id in (select id from public.subscriptions where restaurant_id = '${RESTAURANT}')`, blank: { stripe_subscription_item_id: 'null' } },
  { table: 'public.billing_entitlements', where: mine },
];

const rows = ({ table, columns = 't.*', where = 'true', blank = {} }) => {
  const patch = Object.entries(blank).map(([c, v]) => `'${c}', ${v}`).join(', ');
  return `(select coalesce(jsonb_agg(to_jsonb(r)), '[]') from (select ${columns === 't.*' ? `(jsonb_populate_record(t, jsonb_build_object(${patch}))).*` : columns} from ${table} t where ${where}) r)`;
};
export const demoSql = `jsonb_build_object(${TABLES.map((t) => `'${t.table}', ${rows(t)}`).join(',\n')})`;

// The last look before anything is written to disk: stops the pull when something that looks private got through.
export function assertNoSecrets(demo) {
  const bad = /\b(sk|rk|pk|whsec|sb_secret|sb_publishable)_[A-Za-z0-9]{8,}|\b(acct|cus|sub|pm|pi|price|seti)_[A-Za-z0-9]{10,}|\beyJ[A-Za-z0-9_-]{20,}|[\w.+-]+@[\w-]+\.[a-z]{2,}|(?<![\w./-])\+?1?[ (.-]*\d{3}[ ).-]+\d{3}[ .-]\d{4}\b/gi;
  for (const [table, list] of Object.entries(demo)) for (const row of list) for (const [col, v] of Object.entries(row)) {
    const hit = JSON.stringify(v ?? '').match(bad);
    if (hit) throw new Error(`${table}.${col} looks private (${hit[0].slice(0, 6)}...): blank it in demo-tables.mjs`);
  }
}
