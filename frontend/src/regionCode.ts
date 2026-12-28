// ISO 3166-1 alpha-2 country/region code extraction aligned with
// internal/controller/subscriptions/naming.go.

const COUNTRY_CODES = new Set(
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  ),
);

const AMBIGUOUS_EN_WORDS = new Set(
  "IN TO IS AS AT BY DO GO IT ME MY NO OR SO UP AM AN BE HE IF OF ON WE".split(
    " ",
  ),
);

// Specific regions precede broader names such as 中国 and 印度.
const REGION_NAMES: ReadonlyArray<{
  code: string;
  chinese: string[];
  english: string[];
}> = [
  { code: "HK", chinese: ["香港"], english: ["hong kong", "hongkong"] },
  {
    code: "TW",
    chinese: ["台湾", "台灣", "臺灣", "台北", "臺北", "高雄", "台中"],
    english: ["taiwan", "taipei", "kaohsiung", "taichung"],
  },
  { code: "MO", chinese: ["澳门", "澳門"], english: ["macau", "macao"] },
  {
    code: "CN",
    chinese: [
      "中国",
      "中國",
      "大陆",
      "大陸",
      "内地",
      "北京",
      "上海",
      "深圳",
      "广州",
      "杭州",
      "成都",
    ],
    english: [
      "china",
      "beijing",
      "shanghai",
      "shenzhen",
      "guangzhou",
      "hangzhou",
      "chengdu",
    ],
  },
  {
    code: "JP",
    chinese: ["日本", "东京", "東京", "大阪", "福冈", "名古屋"],
    english: ["japan", "tokyo", "osaka", "fukuoka", "nagoya"],
  },
  { code: "SG", chinese: ["新加坡", "狮城"], english: ["singapore"] },
  {
    code: "US",
    chinese: [
      "美国",
      "美國",
      "洛杉矶",
      "圣何塞",
      "硅谷",
      "西雅图",
      "纽约",
      "芝加哥",
      "达拉斯",
      "旧金山",
      "迈阿密",
      "华盛顿",
      "凤凰城",
      "拉斯维加斯",
    ],
    english: [
      "usa",
      "united states",
      "los angeles",
      "san jose",
      "silicon valley",
      "seattle",
      "new york",
      "chicago",
      "dallas",
      "san francisco",
      "miami",
      "washington",
      "phoenix",
      "las vegas",
      "ashburn",
    ],
  },
  {
    code: "GB",
    chinese: ["英国", "英格兰", "伦敦", "曼彻斯特"],
    english: ["united kingdom", "britain", "england", "london", "manchester"],
  },
  {
    code: "DE",
    chinese: ["德国", "法兰克福", "柏林", "慕尼黑"],
    english: ["germany", "frankfurt", "berlin", "munich"],
  },
  {
    code: "NL",
    chinese: ["荷兰", "阿姆斯特丹", "鹿特丹"],
    english: ["netherlands", "holland", "amsterdam", "rotterdam"],
  },
  {
    code: "KR",
    chinese: ["韩国", "首尔", "汉城", "春川", "釜山", "仁川"],
    english: ["south korea", "korea", "seoul", "chuncheon", "busan", "incheon"],
  },
  { code: "FR", chinese: ["法国", "巴黎", "马赛"], english: ["france", "paris", "marseille"] },
  {
    code: "CA",
    chinese: ["加拿大", "多伦多", "温哥华", "蒙特利尔"],
    english: ["canada", "toronto", "vancouver", "montreal", "montréal"],
  },
  {
    code: "AU",
    chinese: ["澳大利亚", "澳洲", "悉尼", "墨尔本", "珀斯"],
    english: ["australia", "sydney", "melbourne", "perth"],
  },
  {
    code: "RU",
    chinese: ["俄罗斯", "莫斯科", "圣彼得堡", "海参崴"],
    english: ["russia", "moscow", "st petersburg", "vladivostok"],
  },
  {
    code: "TR",
    chinese: ["土耳其", "伊斯坦布尔", "安卡拉"],
    english: ["turkey", "türkiye", "istanbul", "ankara"],
  },
  {
    code: "MY",
    chinese: ["马来西亚", "大马", "吉隆坡"],
    english: ["malaysia", "kuala lumpur"],
  },
  { code: "TH", chinese: ["泰国", "曼谷"], english: ["thailand", "bangkok"] },
  {
    code: "VN",
    chinese: ["越南", "河内", "胡志明"],
    english: ["vietnam", "viet nam", "hanoi", "ho chi minh", "saigon"],
  },
  {
    code: "ID",
    chinese: ["印度尼西亚", "印尼", "雅加达"],
    english: ["indonesia", "jakarta"],
  },
  {
    code: "IN",
    chinese: ["印度", "孟买", "德里", "班加罗尔", "海得拉巴", "钦奈"],
    english: ["india", "mumbai", "delhi", "bangalore", "bengaluru", "hyderabad", "chennai"],
  },
  { code: "PH", chinese: ["菲律宾", "马尼拉"], english: ["philippines", "manila"] },
  {
    code: "CH",
    chinese: ["瑞士", "苏黎世", "日内瓦"],
    english: ["switzerland", "zurich", "zürich", "geneva"],
  },
  { code: "SE", chinese: ["瑞典", "斯德哥尔摩"], english: ["sweden", "stockholm"] },
  { code: "FI", chinese: ["芬兰", "赫尔辛基"], english: ["finland", "helsinki"] },
  { code: "NO", chinese: ["挪威", "奥斯陆"], english: ["norway", "oslo"] },
  { code: "PL", chinese: ["波兰", "华沙"], english: ["poland", "warsaw"] },
  { code: "RO", chinese: ["罗马尼亚", "布加勒斯特"], english: ["romania", "bucharest"] },
  { code: "IT", chinese: ["意大利", "罗马", "米兰"], english: ["italy", "rome", "milan"] },
  { code: "ES", chinese: ["西班牙", "马德里", "巴塞罗那"], english: ["spain", "madrid", "barcelona"] },
  { code: "PT", chinese: ["葡萄牙", "里斯本"], english: ["portugal", "lisbon"] },
  {
    code: "BR",
    chinese: ["巴西", "圣保罗", "里约热内卢"],
    english: ["brazil", "sao paulo", "são paulo", "rio de janeiro"],
  },
  {
    code: "AE",
    chinese: ["阿联酋", "阿拉伯联合酋长国", "迪拜", "阿布扎比"],
    english: ["uae", "united arab emirates", "dubai", "abu dhabi"],
  },
  { code: "IE", chinese: ["爱尔兰", "都柏林"], english: ["ireland", "dublin"] },
  { code: "AT", chinese: ["奥地利", "维也纳"], english: ["austria", "vienna"] },
  { code: "BE", chinese: ["比利时", "布鲁塞尔"], english: ["belgium", "brussels"] },
  { code: "CZ", chinese: ["捷克", "布拉格"], english: ["czechia", "czech republic", "prague"] },
  { code: "DK", chinese: ["丹麦", "哥本哈根"], english: ["denmark", "copenhagen"] },
  { code: "GR", chinese: ["希腊", "雅典"], english: ["greece", "athens"] },
  { code: "HU", chinese: ["匈牙利", "布达佩斯"], english: ["hungary", "budapest"] },
  { code: "IL", chinese: ["以色列", "特拉维夫"], english: ["israel", "tel aviv"] },
  { code: "MX", chinese: ["墨西哥"], english: ["mexico"] },
  {
    code: "NZ",
    chinese: ["新西兰", "奥克兰", "惠灵顿"],
    english: ["new zealand", "auckland", "wellington"],
  },
  {
    code: "SA",
    chinese: ["沙特", "利雅得", "吉达"],
    english: ["saudi arabia", "riyadh", "jeddah"],
  },
  {
    code: "ZA",
    chinese: ["南非", "约翰内斯堡", "开普敦"],
    english: ["south africa", "johannesburg", "cape town"],
  },
  { code: "UA", chinese: ["乌克兰", "基辅"], english: ["ukraine", "kyiv", "kiev"] },
  { code: "AR", chinese: ["阿根廷", "布宜诺斯艾利斯"], english: ["argentina", "buenos aires"] },
  { code: "CL", chinese: ["智利", "圣地亚哥"], english: ["chile", "santiago"] },
  { code: "CO", chinese: ["哥伦比亚", "波哥大"], english: ["colombia", "bogota", "bogotá"] },
  { code: "LU", chinese: ["卢森堡"], english: ["luxembourg"] },
  { code: "IS", chinese: ["冰岛", "雷克雅未克"], english: ["iceland", "reykjavik", "reykjavík"] },
  {
    code: "KZ",
    chinese: ["哈萨克斯坦", "阿拉木图", "阿斯塔纳"],
    english: ["kazakhstan", "almaty", "astana"],
  },
  { code: "MN", chinese: ["蒙古国", "乌兰巴托"], english: ["mongolia", "ulaanbaatar"] },
  { code: "PK", chinese: ["巴基斯坦", "卡拉奇", "伊斯兰堡"], english: ["pakistan", "karachi", "islamabad"] },
  { code: "NG", chinese: ["尼日利亚", "拉各斯"], english: ["nigeria", "lagos"] },
  { code: "EG", chinese: ["埃及", "开罗"], english: ["egypt", "cairo"] },
  { code: "KH", chinese: ["柬埔寨", "金边"], english: ["cambodia", "phnom penh"] },
  { code: "LA", chinese: ["老挝", "万象"], english: ["laos", "vientiane"] },
  { code: "MM", chinese: ["缅甸", "仰光"], english: ["myanmar", "burma", "yangon"] },
];

function normalizeCountryCode(token: string): string {
  if (token.length !== 2) return "";
  const upper = token.toUpperCase();
  if (upper === "UK") return "GB";
  return COUNTRY_CODES.has(upper) ? upper : "";
}

function extractFlagCode(region: string): string {
  let first = 0;
  for (const ch of region) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x1f1e6 || cp > 0x1f1ff) {
      first = 0;
      continue;
    }
    if (first !== 0) {
      const code =
        String.fromCharCode(65 + (first - 0x1f1e6)) +
        String.fromCharCode(65 + (cp - 0x1f1e6));
      return normalizeCountryCode(code);
    }
    first = cp;
  }
  return "";
}

/**
 * Extract uppercase ISO 3166-1 alpha-2 country/region code (e.g. "HK", "JP", "US")
 * from a node's region string. Returns "" if unrecognized.
 */
export function extractRegionCode(raw?: string | null): string {
  const region = (raw || "").trim();
  if (!region) return "";

  const fromFlag = extractFlagCode(region);
  if (fromFlag) return fromFlag;

  const exact = normalizeCountryCode(region);
  if (exact) return exact;

  const tokens = region
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
  const words = ` ${tokens.join(" ").toLowerCase()} `;

  for (const entry of REGION_NAMES) {
    for (const cn of entry.chinese) {
      if (region.includes(cn)) return entry.code;
    }
    for (const en of entry.english) {
      if (words.includes(` ${en} `)) return entry.code;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const code = normalizeCountryCode(t);
    if (!code) continue;
    if ((i !== 0 || t !== code) && AMBIGUOUS_EN_WORDS.has(code)) {
      continue;
    }
    return code;
  }

  return "";
}
