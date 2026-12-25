// The POS texts (docs/phase2/wave5-couriers-pos.md §4.5), spread into CATALOG by one import line in
// ./notify-catalog.ts. Pure data, imports nothing (the catalog test loads it in Node).
// Queued by _shared/pos-square.ts, deployed with notify-worker. pos_sync_failed opens {admin_path} in the back
// office: notifyLink has to know the key. pos_order_cancelled opens the orders page, as staff notices do.

export const POS_CATALOG = {
  pos_sync_failed: {
    audience: 'staff',
    title: {
      en: 'POS sync problem',
      es: 'Problema de sincronización del POS',
      vi: 'Sự cố đồng bộ POS',
      th: 'ซิงก์ POS มีปัญหา',
    },
    body: {
      en: '{provider} needs a look on the POS page.',
      es: '{provider} necesita revisión en la página POS.',
      vi: '{provider} cần xem lại ở trang POS.',
      th: '{provider} ต้องตรวจในหน้าระบบ POS',
    },
    cta: 'generic',
  },
  pos_order_cancelled: {
    audience: 'staff',
    title: {
      en: 'Cancelled in the POS',
      es: 'Cancelado en el POS',
      vi: 'Đã hủy trên POS',
      th: 'ออเดอร์ถูกยกเลิกใน POS',
    },
    body: {
      en: 'Order {order_number} was cancelled in {provider}. Here it is still open: cancel or refund it if needed.',
      es: 'El pedido {order_number} se canceló en {provider}. Aquí sigue abierto: cancélalo o reembólsalo si hace falta.',
      vi: 'Đơn {order_number} đã bị hủy trong {provider}. Ở đây đơn vẫn mở: hãy hủy hoặc hoàn tiền nếu cần.',
      th: 'ออเดอร์ {order_number} ถูกยกเลิกใน {provider} แต่ในระบบนี้ยังเปิดอยู่ ยกเลิกหรือคืนเงินหากจำเป็น',
    },
    cta: 'open_orders',
  },
} as const;
