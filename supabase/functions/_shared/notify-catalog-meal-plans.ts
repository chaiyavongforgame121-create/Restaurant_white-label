// Meal plan notification texts (docs/phase2/wave4-catering-meal-plans.md §8), spread into CATALOG by one
// import line in ./notify-catalog.ts, plus where a meal plan message opens and its refund word.
//
// Pure data and pure functions, imports nothing: notify-worker imports it as
// '../_shared/notify-catalog-meal-plans.ts' and
// packages/shared/src/i18n/notify-catalog-meal-plans-edge.test.ts loads it in Node.
//
// The database queues {subscription_id, plan_name, timezone} plus, per template: event_at (started,
// order_failed), charge_at and total (upcoming), total and refund_kind (cancelled), customer (the two
// staff ones) and error (order_failed). The worker fills {event_time} and {charge_date} (eventTimeVars in
// ./notify-catalog-catering.ts), {refund_kind} and {error} (mealPlanVars below) and formats {total}.

export const MEAL_PLAN_CATALOG = {
  meal_plan_started: {
    audience: 'customer',
    title: {
      en: 'Your meal plan is on',
      es: 'Tu plan de comidas está activo',
      vi: 'Gói bữa ăn đã bắt đầu',
      th: 'แพ็กเกจมื้ออาหารเริ่มแล้ว',
    },
    body: {
      en: '{plan_name} starts {event_time}. Change days before each cutoff.',
      es: '{plan_name} empieza el {event_time}. Cambia días antes de cada cierre.',
      vi: '{plan_name} bắt đầu {event_time}. Đổi ngày trước mỗi hạn chót.',
      th: '{plan_name} เริ่ม {event_time} เปลี่ยนวันได้ก่อนเวลาปิดรับแต่ละวัน',
    },
    cta: 'open',
  },
  // Q11, California AB 2863: 3 days before every automatic charge.
  meal_plan_upcoming: {
    audience: 'customer',
    title: {
      en: 'Your plan renews soon',
      es: 'Tu plan se renueva pronto',
      vi: 'Gói sắp gia hạn',
      th: 'แพ็กเกจใกล้ต่ออายุ',
    },
    body: {
      en: '{plan_name} renews on {charge_date} for {total}. Turn off auto-renew anytime.',
      es: '{plan_name} se renueva el {charge_date} por {total}. Desactiva la renovación cuando quieras.',
      vi: '{plan_name} gia hạn ngày {charge_date}, {total}. Tắt tự gia hạn bất cứ lúc nào.',
      th: '{plan_name} จะต่ออายุวันที่ {charge_date} ยอด {total} ปิดการต่ออายุอัตโนมัติได้ทุกเมื่อ',
    },
    cta: 'open',
  },
  meal_plan_paused: {
    audience: 'customer',
    title: { en: 'Plan paused', es: 'Plan en pausa', vi: 'Đã tạm dừng gói', th: 'หยุดแพ็กเกจชั่วคราว' },
    body: {
      en: "{plan_name} is paused. Resume when you're ready.",
      es: '{plan_name} está en pausa. Reanúdalo cuando quieras.',
      vi: '{plan_name} đang tạm dừng. Tiếp tục khi bạn sẵn sàng.',
      th: '{plan_name} หยุดชั่วคราวแล้ว กลับมาใช้ได้เมื่อพร้อม',
    },
    cta: 'open',
  },
  meal_plan_cancelled: {
    audience: 'customer',
    title: { en: 'Plan cancelled', es: 'Plan cancelado', vi: 'Đã hủy gói', th: 'ยกเลิกแพ็กเกจแล้ว' },
    body: {
      en: '{plan_name} is cancelled. Remaining days: {total} back as {refund_kind}.',
      es: '{plan_name} fue cancelado. Días restantes: {total} devueltos como {refund_kind}.',
      vi: '{plan_name} đã hủy. Ngày còn lại: hoàn {total} dưới dạng {refund_kind}.',
      th: '{plan_name} ถูกยกเลิก วันที่เหลือคืน {total} เป็น{refund_kind}',
    },
    cta: 'open',
  },
  meal_plan_order_failed: {
    audience: 'staff',
    title: {
      en: 'Meal plan day not sent',
      es: 'Día del plan no enviado',
      vi: 'Chưa gửi được ngày của gói',
      th: 'ส่งมื้อของแพ็กเกจไม่สำเร็จ',
    },
    body: {
      en: '{plan_name} for {customer} on {event_time} needs you: {error}.',
      es: '{plan_name} de {customer} el {event_time} necesita atención: {error}.',
      vi: '{plan_name} của {customer} vào {event_time} cần xử lý: {error}.',
      th: '{plan_name} ของ {customer} วันที่ {event_time} ต้องจัดการ: {error}',
    },
    cta: 'open',
  },
  meal_plan_payment_mismatch: {
    audience: 'staff',
    title: {
      en: 'Meal plan payment needs a look',
      es: 'Pago de plan por revisar',
      vi: 'Cần kiểm tra thanh toán gói',
      th: 'ต้องตรวจสอบการชำระแพ็กเกจ',
    },
    body: {
      en: "A payment for {customer}'s {plan_name} did not match the plan.",
      es: 'Un pago del plan {plan_name} de {customer} no coincide.',
      vi: 'Khoản thanh toán {plan_name} của {customer} không khớp.',
      th: 'การชำระ {plan_name} ของ {customer} ไม่ตรงกับแพ็กเกจ',
    },
    cta: 'open',
  },
} as const;

/** How the money of a cancelled plan's remaining days came back; the database queues the key. */
const REFUND_KIND = {
  credit: { en: 'credit', es: 'crédito', vi: 'tín dụng', th: 'เครดิต' },
  refund: { en: 'card refund', es: 'reembolso a la tarjeta', vi: 'tiền hoàn về thẻ', th: 'เงินคืนเข้าบัตร' },
  // Staff's cancel_cash.
  cash: { en: 'cash', es: 'efectivo', vi: 'tiền mặt', th: 'เงินสด' },
} as const;

/** Why a day did not become an order, in the words of the admin's Days tab (mealPlans.days.reason_*). */
const ORDER_ERROR = {
  service_date_passed: {
    en: 'the day has passed',
    es: 'el día ya pasó',
    vi: 'ngày đã qua',
    th: 'เลยวันนั้นไปแล้ว',
  },
  no_active_dish: {
    en: 'no dish of this meal is on the menu',
    es: 'ningún plato de esta comida está en el menú',
    vi: 'không món nào của bữa này còn trên thực đơn',
    th: 'ไม่มีเมนูของมื้อนี้อยู่ในเมนูร้านแล้ว',
  },
  branch_closed_at_scheduled_time: {
    en: 'the branch is closed at that time',
    es: 'la sucursal está cerrada a esa hora',
    vi: 'chi nhánh đóng cửa vào giờ đó',
    th: 'สาขาปิดในเวลานั้น',
  },
  delivery_not_available_at_that_time: {
    en: 'the branch doesn’t deliver at that time',
    es: 'la sucursal no hace entregas a esa hora',
    vi: 'chi nhánh không giao hàng vào giờ đó',
    th: 'สาขาไม่จัดส่งในเวลานั้น',
  },
  outside_scheduling_window: {
    en: 'that time is outside the hours set for booking a delivery',
    es: 'esa hora está fuera del horario para reservar entregas',
    vi: 'giờ đó nằm ngoài khung giờ đặt trước giao hàng',
    th: 'เวลานั้นอยู่นอกช่วงที่เปิดให้จองจัดส่ง',
  },
  other: {
    en: 'the kitchen order was refused',
    es: 'se rechazó el pedido de cocina',
    vi: 'đơn gửi bếp bị từ chối',
    th: 'ระบบไม่รับออเดอร์เข้าครัว',
  },
} as const;

/** `refund_kind` and `error`, codes in the database, in the reader's language. An unknown refund_kind stays as queued. */
export function mealPlanVars(
  vars: Record<string, unknown>,
  locale: 'en' | 'es' | 'vi' | 'th',
): { refund_kind?: string; error?: string } {
  const { refund_kind: kind, error } = vars;
  return {
    ...(typeof kind === 'string' && Object.hasOwn(REFUND_KIND, kind) ? { refund_kind: REFUND_KIND[kind as keyof typeof REFUND_KIND][locale] } : {}),
    ...(typeof error === 'string'
      ? { error: ORDER_ERROR[Object.hasOwn(ORDER_ERROR, error) ? (error as keyof typeof ORDER_ERROR) : 'other'][locale] }
      : {}),
  };
}

/** A path on the app's own origin ("/x", never "//host" or "/\host"), as notify-catalog's localPath. */
const localPath = (v: unknown): string | null => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "&from=2027-03-14", the branch's date of event_at; '' when either is missing or wrong. */
function fromDay(vars: Record<string, unknown>): string {
  try {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: String(vars.timezone), year: 'numeric', month: '2-digit', day: '2-digit' });
    return `&from=${day.format(new Date(String(vars.event_at)))}`;
  } catch {
    return '';
  }
}

/** Where a meal plan message opens: staff the failed day or the subscribers, customers the subscription's own page. */
export function mealPlanLink(
  template: string,
  vars: Record<string, unknown>,
  branchId: string | null,
): { app: 'web' | 'admin'; path: string } {
  if (template === 'meal_plan_order_failed' || template === 'meal_plan_payment_mismatch') {
    const tab = template === 'meal_plan_order_failed' ? `days${fromDay(vars)}` : 'subscribers';
    return { app: 'admin', path: branchId ? `/b/${encodeURIComponent(branchId)}/meal-plans?tab=${tab}` : '/' };
  }
  const storefront = localPath(vars.storefront_path);
  const id = typeof vars.subscription_id === 'string' && UUID.test(vars.subscription_id) ? vars.subscription_id : null;
  return { app: 'web', path: storefront && id ? `${storefront}/account/meal-plans/${id}` : (storefront ?? '/') };
}
