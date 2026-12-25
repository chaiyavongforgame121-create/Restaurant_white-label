// Shared by every part of the local stack. TEST VALUES FOR LOCALHOST ONLY: none of these keys, secrets or passwords
// exists anywhere else, and nothing here may ever be used on a real project.
export const URLS = { api: 'http://127.0.0.1:54321', functions: 'http://127.0.0.1:54331', stripe: 'http://127.0.0.1:54341' };
// Where the apps run on this PC (their own dev scripts' ports).
export const APPS = { web: 'http://localhost:3000', admin: 'http://localhost:3004', driver: 'http://localhost:3001' };
export const KEYS = { publishable: 'sb_publishable_local', secret: 'sb_secret_local' };
export const JWT_SECRET = 'local-only-jwt-signing-secret-not-for-any-real-project';
export const PASSWORD = 'local-only-1234';
// The functions read these from their environment; the cron jobs send the same values from private.app_settings.
export const WORKERS = {
  NOTIFY_WORKER_SECRET: 'local-notify-worker-secret',
  PAYMENTS_WORKER_SECRET: 'local-payments-worker-secret',
  COURIER_WORKER_SECRET: 'local-courier-worker-secret',
  POS_WORKER_SECRET: 'local-pos-worker-secret',
};
export const RESTAURANT = '33333333-3333-3333-3333-333333333333';
export const BRANCHES = {
  hamburger: '44444444-4444-4444-4444-444444444444',
  thai: 'd0b26b93-4539-4065-8b16-bcfa1e5b8083',
  catering: 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac',
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// auth.users ids, the same after every load. The ones that are not 00000000... are ids that supabase/tests names; the people are made up.
export const USERS = {
  owner: id(1), manager: id(2), platform: 'a0000000-0000-0000-0000-000000000001', admin: '147d5c02-04e7-44af-8595-337605d785e6', otherOwner: id(3), cashier2: id(7), kitchen2: id(8),
  cashier: 'a2222222-2222-2222-2222-222222222222', kitchen: 'a3333333-3333-3333-3333-333333333333',
  driver: 'a4444444-4444-4444-4444-444444444444', driver2: id(6),
  customers: ['a1111111-1111-1111-1111-111111111111', '1e74fba1-cebf-46b1-a963-fb4915bd899d', '8c8c806e-a883-4c19-9045-820f44fe21f6', id(104), id(105), id(106)],
};
// Each branch's connected account at the fake Stripe.
export const STRIPE_ACCOUNTS = { hamburger: 'acct_localhamburger', thai: 'acct_localthai', catering: 'acct_localcatering' };
// The functions read these from their environment; the fake Stripe accepts these keys only and signs its webhooks with these secrets.
export const STRIPE_ENV = {
  STRIPE_SECRET_KEY: 'sk_test_local', STRIPE_PUBLISHABLE_KEY: 'pk_test_local',
  STRIPE_WEBHOOK_SECRET: 'whsec_local_platform', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_local_connect',
};
// What the apps are built with (build-apps.mjs) and started with (up.mjs --apps); process values win over .env.local.
// The empty ones switch off maps, web push and Sentry. The storefront gets its Stripe key from the functions, not from here.
export const APP_ENV = {
  NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', LOCAL_STACK_DIST_DIR: '.next-local', ENABLE_TEST_AUTH: '1',
  NEXT_PUBLIC_SUPABASE_URL: URLS.api, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: KEYS.publishable, NEXT_PUBLIC_SUPABASE_ANON_KEY: '',
  NEXT_PUBLIC_SITE_URL: APPS.web, NEXT_PUBLIC_MERCHANT_URL: APPS.admin, NEXT_PUBLIC_DRIVER_APP_URL: APPS.driver, NEXT_PUBLIC_BUILD_ID: 'local-stack',
  NEXT_PUBLIC_MAPBOX_TOKEN: '', NEXT_PUBLIC_VAPID_PUBLIC_KEY: '', NEXT_PUBLIC_SENTRY_DSN: '', SENTRY_DSN: '',
};
export const PW_COOKIE = 'local_stack_browser'; // pw.mjs shows itself to guard.mjs with it
// What the apps and the test browser may reach: this PC, and the photos of the copied menu.
export const isLocal = (host) => /^(localhost|127\.0\.0\.1|\[?::1\]?|[\w.-]+\.localhost)$/.test(host);
export const isPhoto = (method, url) => method === 'GET' && /^https:\/\/[a-z0-9]{20}\.supabase\.co\/storage\/v1\/(object|render\/image)\/public\//.test(url);
