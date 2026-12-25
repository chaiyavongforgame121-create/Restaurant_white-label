# Local test system

A copy of the FavorNoms backend that runs on this PC, for free, with the three real apps on top. You can sign in as
anybody, order, pay, cook, deliver and refund. Nothing you do here reaches the live system, a customer or a vendor.

## ภาษาไทย (สำหรับเจ้าของร้าน)

ระบบนี้คือ FavorNoms ชุดทดลองที่อยู่ในเครื่องนี้เครื่องเดียว ไม่มีค่าใช้จ่าย ลองสั่งอาหาร จ่ายเงิน ทำครัว คืนเงินได้เต็มที่
ไม่กระทบระบบจริง ไม่มีข้อมูลลูกค้าจริง และไม่มีเงินจริง

- **เปิด:** `node scripts/local-stack/up.mjs --apps` รอประมาณ 1 นาที
- **ปิด:** `node scripts/local-stack/down.mjs` ปิดทุกครั้งเมื่อเลิกใช้ เพราะใช้แรมประมาณ 1 GB
- **เข้าดูแบบเจ้าของร้าน:** `node scripts/local-stack/pw.mjs owner th` จะเปิดหน้าต่างที่เข้าสู่ระบบให้แล้ว
  เปลี่ยน `owner` เป็น `kitchen` (ครัว) `cashier` (แคชเชียร์) `customer1` (ลูกค้า) `driver` (คนส่ง) หรือ `platform` (ผู้ดูแลระบบ) ได้
- **ล้างข้อมูลที่ลองไว้:** `node scripts/local-stack/load.mjs` (ต้องปิดระบบก่อน)
- **ของปลอม:** บัตรเครดิต อีเมล SMS การแจ้งเตือน ไรเดอร์ภายนอก (Uber, DoorDash, Nash) Square และ AI ทั้งหมดนี้ไม่ได้ส่งออกไปจริง
  ห้ามใส่เลขบัตรจริง ให้เลือกบัตรทดลองจากรายการในหน้าจ่ายเงิน

## Start and stop

Run everything from the top folder of the repo.

| What | Command |
|---|---|
| Start all | `node scripts/local-stack/up.mjs --apps` (about 1 minute, prints the addresses) |
| Start the backend only | `node scripts/local-stack/up.mjs` |
| Stop all | `node scripts/local-stack/down.mjs` (it stops only what `up.mjs` started) |
| Look around by hand | `node scripts/local-stack/pw.mjs owner` (any person below, then `en th es vi`, then `phone tablet desktop`) |
| Back to clean data, while running | `POST http://127.0.0.1:54321/local/reset` with header `apikey: sb_secret_local` |
| Back to clean data, while stopped | `node scripts/local-stack/load.mjs` |
| After a change in an app | `node scripts/local-stack/build-apps.mjs web` (or `admin`, `driver`; 3 to 5 minutes each), then start again |
| After a change in a function | `node scripts/local-stack/down.mjs functions`, then `up.mjs` |

The apps are at http://localhost:3000 (storefront, menu at `/r/hamburger`), http://localhost:3004 (back office) and
http://localhost:3001 (riders). Use `localhost`, not `127.0.0.1`. Use the window that `pw.mjs` opens (Edge, with an
empty profile). Another browser can look around too, but not pay by card: the real Stripe page is blocked there.

The whole system uses about 1 GB of memory, up to 1.4 GB after heavy use. Logs are in `.data/logs`, screenshots in `.data/shots`.

### The first time on another PC

`npm install --prefix scripts/local-stack`, then `pull.mjs`, `load.mjs` and `build-apps.mjs`. `pull.mjs` reads the
schema and the demo menu from live. It needs `LIVE_SQL`, the path of a PowerShell script with the parameters
`-File <query> -Out <answer> -Mode read-only` that runs
`npx supabase db query --linked --project-ref <ref> --read-only -f <query>` and exits with the CLI's code
(3 means "busy, try again"). Run it again after a migration went live, then `load.mjs`.

## People

The password is `PASSWORD` in `config.mjs`, the same for all. It is a test value that works only here.

| Who | Sign in with |
|---|---|
| Owner and manager, every branch | `owner@local.test`, `manager@local.test` |
| Admin, till and kitchen, branch Hamburger only | `admin@local.test`, `cashier@local.test`, `kitchen@local.test` |
| Till and kitchen, every branch | `cashier2@local.test`, `kitchen2@local.test` |
| FavorNoms platform admin | `platform@local.test` |
| Owner of another restaurant (must see nothing of this one) | `other-owner@local.test` |
| Riders | `driver@local.test`, and `+1 555 020 0002` |
| Customers | `+1 555 010 0001` to `0006` |

## What is real and what is fake

Real: the three apps and all Edge Functions, from this folder; and all database code (tables, policies, functions,
scheduled jobs), as it was on live at the last `pull.mjs`. The menu and the settings are those of Demo-FavorNoms.

| Fake | What happens instead |
|---|---|
| Stripe | `stripe.mjs` answers as Stripe does and sends signed webhooks. The checkout shows a list of test cards. |
| E-mail, SMS, web push | No keys, so the worker marks them failed or skipped. Read them, and the links in sign-in mails, at http://127.0.0.1:54321/local/outbox |
| Couriers (Uber, DoorDash, Nash), Square | A test account, which only `platform@local.test` can connect: "Test courier" in the branch settings, "Test account" on the POS page |
| AI | The insights report gets a sample text. Menu import, support chat and the writing helpers answer 503, "not configured" |
| Anything else that calls the outside | Refused, and listed under `refused` at the same address |
| Google sign-in, maps | Refused, no map |
| Customers, orders, staff | Invented by `seed.mjs`. Nothing about a person was copied from live. |

Only the public dish photos come from the internet. Everything else that tries to leave the PC is stopped, in the
functions, in the apps (`guard.mjs`) and in the test browser. A photo uploaded here is stored, but the apps do not show it.
The dishes of Hamburger have no photo here: on live they come from Unsplash, which is not allowed. The other two branches show theirs.

## Switching a feature on

The restaurant has every feature; each branch has its own switches in `branches.settings`. Catering, meal plans, company
accounts, screens, POS and couriers are off at first. In a script:

```js
await sql('update branches set settings = settings || $2 where id = $1', [BRANCHES.hamburger, {
  catering_enabled: true, meal_plans_enabled: true, corporate_enabled: true, signage_enabled: true, pos_integration_enabled: true, courier_mode: 'own_first',
}]);
await sql(`update menu_categories set menu_scope = 'both' where branch_id = $1`, [BRANCHES.hamburger]); // else the catering menu is empty
```

## Known fault of the apps, not of this system

After an action on the Orders page (a refund, a note) the row sometimes keeps its old text until the page is loaded
again. The new data has arrived, but Next.js 15.5.18 never puts it on the screen. A test must load the page again.

## Tests

| Command | What it proves |
|---|---|
| `node --test scripts/local-stack/flows.test.mjs` | The main flows in the real apps: sign-up, cash and card order, kitchen, till, refund, platform. Needs `--apps`. |
| `node --test scripts/local-stack/server.test.mjs` | The backend through the real supabase-js. Needs `up.mjs`. |
| `node --test scripts/local-stack/stripe.test.mjs scripts/local-stack/stripe-js.test.mjs` | The fake Stripe |
| `node scripts/local-stack/check.mjs` | The local schema is the one pulled from live |
| `node scripts/local-stack/check.mjs tests` | The suites of `supabase/tests` |

The first two reset the data, so they fail when they run at the same time: for both in one command add `--test-concurrency=1`. To write a test of your own, start from `pw.mjs`:

```js
import { closeAll, open, sql, tick } from './pw.mjs';
const o = await open('owner', { locale: 'th', viewport: 'phone' });
await o.go('/');                    // waits until the page answers
await o.shot('home');               // .data/shots/home.png
console.log(o.problems);            // page errors, failed requests, missing translations, overflow
await tick('name-of-a-cron-job');   // runs a scheduled job now
await closeAll();
```
