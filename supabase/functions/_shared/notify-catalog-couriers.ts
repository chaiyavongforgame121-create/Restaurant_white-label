// The outside couriers' texts (docs/phase2/wave5-couriers-pos.md §2.10), spread into CATALOG by one import
// line in ./notify-catalog.ts. Pure data, imports nothing (the catalog test loads it in Node).
// Queued by _shared/courier-adapters.ts, deployed with notify-worker. courier_assigned opens the order page,
// courier_failed opens {admin_path} in the back office: notifyLink has to know both keys.

export const COURIER_CATALOG = {
  courier_assigned: {
    audience: 'customer',
    title: {
      en: 'Courier on the way',
      es: 'Repartidor en camino',
      vi: 'Tài xế đang đến',
      th: 'ไรเดอร์กำลังมา',
    },
    body: {
      en: '{courier_name} from {provider} is picking up order {order_number}.',
      es: '{courier_name} de {provider} recogerá el pedido {order_number}.',
      vi: '{courier_name} của {provider} đang đến lấy đơn {order_number}.',
      th: '{courier_name} จาก {provider} กำลังไปรับออเดอร์ {order_number}',
    },
    cta: 'view_order',
  },
  courier_failed: {
    audience: 'staff',
    title: {
      en: 'Courier problem',
      es: 'Problema con el repartidor',
      vi: 'Sự cố tài xế',
      th: 'ไรเดอร์ภายนอกมีปัญหา',
    },
    body: {
      en: 'Order {order_number} needs a look on Live deliveries.',
      es: 'El pedido {order_number} necesita revisión en Entregas en vivo.',
      vi: 'Đơn {order_number} cần xem lại ở Giao hàng trực tiếp.',
      th: 'ออเดอร์ {order_number} ต้องตรวจในหน้าการจัดส่งสด',
    },
    cta: 'open_orders',
  },
} as const;
