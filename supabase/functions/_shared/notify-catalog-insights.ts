// The AI analyst's "your report is ready" texts (docs/phase2/wave4-insights.md §5), spread into CATALOG by
// one import line in ./notify-catalog.ts. Pure data, imports nothing (the catalog test loads it in Node).
// Queued by private.insights_notify with {branch_name}; deployed with notify-worker.

export const INSIGHTS_CATALOG = {
  insights_weekly_ready: {
    audience: 'staff',
    title: {
      en: 'Your weekly report is ready',
      es: 'Tu informe semanal está listo',
      vi: 'Báo cáo tuần đã sẵn sàng',
      th: 'รายงานประจำสัปดาห์พร้อมแล้ว',
    },
    body: {
      en: '{branch_name}: how last week went and what to try next.',
      es: '{branch_name}: cómo fue la semana pasada y qué probar ahora.',
      vi: '{branch_name}: tuần trước thế nào và nên thử gì tiếp.',
      th: '{branch_name}: สัปดาห์ที่แล้วเป็นอย่างไร และควรลองอะไรต่อ',
    },
    cta: 'generic',
  },
  insights_monthly_ready: {
    audience: 'staff',
    title: {
      en: 'Your monthly report is ready',
      es: 'Tu informe mensual está listo',
      vi: 'Báo cáo tháng đã sẵn sàng',
      th: 'รายงานประจำเดือนพร้อมแล้ว',
    },
    body: {
      en: '{branch_name}: how last month went and what to try next.',
      es: '{branch_name}: cómo fue el mes pasado y qué probar ahora.',
      vi: '{branch_name}: tháng trước thế nào và nên thử gì tiếp.',
      th: '{branch_name}: เดือนที่แล้วเป็นอย่างไร และควรลองอะไรต่อ',
    },
    cta: 'generic',
  },
  insights_both_ready: {
    audience: 'staff',
    title: {
      en: 'Your weekly and monthly reports are ready',
      es: 'Tus informes semanal y mensual están listos',
      vi: 'Báo cáo tuần và tháng đã sẵn sàng',
      th: 'รายงานประจำสัปดาห์และประจำเดือนพร้อมแล้ว',
    },
    body: {
      en: '{branch_name}: last week, last month, and what to try next.',
      es: '{branch_name}: la semana pasada, el mes pasado y qué probar ahora.',
      vi: '{branch_name}: tuần trước, tháng trước và nên thử gì tiếp.',
      th: '{branch_name}: สัปดาห์ที่แล้ว เดือนที่แล้ว และควรลองอะไรต่อ',
    },
    cta: 'generic',
  },
} as const;
