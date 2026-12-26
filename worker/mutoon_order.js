// Ordering for the audiobooks section: the mutoon of متون طالب العلم come
// first in their own numbered order — the twenty of the levels (1-20), then
// the additional ones (21-55) in the official site's numbering — and every
// other audiobook follows after them. The rank lives here, not in channel
// order, so it survives new books arriving in the source channel.
export default {
  // catalog ids (audio_books.id / KV index id)
  ids: {
    3981: 2, 3987: 3, 17103: 5, 4005: 6, 1282: 7, 3913: 8, 4003: 9, 4013: 10,
    3996: 11, 3989: 12, 4000: 13, 4011: 14, 3998: 15, 3991: 16, 17419: 17,
    17382: 18, 15804: 19,
    4007: 21, 16251: 22, 2285: 23, 14941: 24, 15912: 25, 6265: 27, 15890: 29,
    15909: 31, 15886: 32, 15882: 33, 15875: 34, 6968: 35, 8109: 36, 5023: 38,
    10633: 39, 3694: 41, 16018: 43, 17253: 46, 597: 53,
  },
  // books added from the bot carry no catalog id yet: matched by title prefix
  titles: [
    ['الأذكار والآداب', 1],
    ['نواقض الإسلام', 4],
    ['الجامع لما في الصحيحين', 20],
    ['المحرر في أحاديث الأحكام', 26],
    ['نظم الدرر في علم الأثر', 28],
    ['لامية الأفعال', 30],
    ['قصيدة في فضل أم المؤمنين عائشة', 37],
    ['الدرة المضية', 40],
    ['قطر الندى', 42],
    ['القصيدة الخزرجية', 44],
    ['ناظمة الزهر', 45],
    ['مرتقى الوصول', 47],
    ['كتاب العلم لأبي خيثمة', 48],
    ['قصيدة في السنة', 49],
    ['بداية السول', 50],
    ['القصيدة التائية في الافتقار', 51],
    ['كتاب عمر بن الخطاب في القضاء', 52],
    ['اعتقاد الإمام محمد بن إدريس الشافعي', 54],
    ['اعتقاد أبي عبد الله البخاري', 55],
  ],
};
