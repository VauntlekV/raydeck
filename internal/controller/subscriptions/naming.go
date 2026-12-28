package subscriptions

import (
	"strconv"
	"strings"
	"unicode"
)

const countryCodes = " AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW "

// Specific regions precede broader names such as 中国 and 印度.
var regionNames = []struct{ code, chinese, english string }{
	{"HK", "香港", "hong kong|hongkong"},
	{"TW", "台湾 台灣 臺灣 台北 臺北 高雄 台中", "taiwan|taipei|kaohsiung|taichung"},
	{"MO", "澳门 澳門", "macau|macao"},
	{"CN", "中国 中國 大陆 大陸 内地 北京 上海 深圳 广州 杭州 成都", "china|beijing|shanghai|shenzhen|guangzhou|hangzhou|chengdu"},
	{"JP", "日本 东京 東京 大阪 福冈 名古屋", "japan|tokyo|osaka|fukuoka|nagoya"},
	{"SG", "新加坡 狮城", "singapore"},
	{"US", "美国 美國 洛杉矶 圣何塞 硅谷 西雅图 纽约 芝加哥 达拉斯 旧金山 迈阿密 华盛顿 凤凰城 拉斯维加斯", "usa|united states|los angeles|san jose|silicon valley|seattle|new york|chicago|dallas|san francisco|miami|washington|phoenix|las vegas|ashburn"},
	{"GB", "英国 英格兰 伦敦 曼彻斯特", "united kingdom|britain|england|london|manchester"},
	{"DE", "德国 法兰克福 柏林 慕尼黑", "germany|frankfurt|berlin|munich"},
	{"NL", "荷兰 阿姆斯特丹 鹿特丹", "netherlands|holland|amsterdam|rotterdam"},
	{"KR", "韩国 首尔 汉城 春川 釜山 仁川", "south korea|korea|seoul|chuncheon|busan|incheon"},
	{"FR", "法国 巴黎 马赛", "france|paris|marseille"},
	{"CA", "加拿大 多伦多 温哥华 蒙特利尔", "canada|toronto|vancouver|montreal|montréal"},
	{"AU", "澳大利亚 澳洲 悉尼 墨尔本 珀斯", "australia|sydney|melbourne|perth"},
	{"RU", "俄罗斯 莫斯科 圣彼得堡 海参崴", "russia|moscow|st petersburg|vladivostok"},
	{"TR", "土耳其 伊斯坦布尔 安卡拉", "turkey|türkiye|istanbul|ankara"},
	{"MY", "马来西亚 大马 吉隆坡", "malaysia|kuala lumpur"},
	{"TH", "泰国 曼谷", "thailand|bangkok"},
	{"VN", "越南 河内 胡志明", "vietnam|viet nam|hanoi|ho chi minh|saigon"},
	{"ID", "印度尼西亚 印尼 雅加达", "indonesia|jakarta"},
	{"IN", "印度 孟买 德里 班加罗尔 海得拉巴 钦奈", "india|mumbai|delhi|bangalore|bengaluru|hyderabad|chennai"},
	{"PH", "菲律宾 马尼拉", "philippines|manila"},
	{"CH", "瑞士 苏黎世 日内瓦", "switzerland|zurich|zürich|geneva"},
	{"SE", "瑞典 斯德哥尔摩", "sweden|stockholm"},
	{"FI", "芬兰 赫尔辛基", "finland|helsinki"},
	{"NO", "挪威 奥斯陆", "norway|oslo"},
	{"PL", "波兰 华沙", "poland|warsaw"},
	{"RO", "罗马尼亚 布加勒斯特", "romania|bucharest"},
	{"IT", "意大利 罗马 米兰", "italy|rome|milan"},
	{"ES", "西班牙 马德里 巴塞罗那", "spain|madrid|barcelona"},
	{"PT", "葡萄牙 里斯本", "portugal|lisbon"},
	{"BR", "巴西 圣保罗 里约热内卢", "brazil|sao paulo|são paulo|rio de janeiro"},
	{"AE", "阿联酋 阿拉伯联合酋长国 迪拜 阿布扎比", "uae|united arab emirates|dubai|abu dhabi"},
	{"IE", "爱尔兰 都柏林", "ireland|dublin"},
	{"AT", "奥地利 维也纳", "austria|vienna"},
	{"BE", "比利时 布鲁塞尔", "belgium|brussels"},
	{"CZ", "捷克 布拉格", "czechia|czech republic|prague"},
	{"DK", "丹麦 哥本哈根", "denmark|copenhagen"},
	{"GR", "希腊 雅典", "greece|athens"},
	{"HU", "匈牙利 布达佩斯", "hungary|budapest"},
	{"IL", "以色列 特拉维夫", "israel|tel aviv"},
	{"MX", "墨西哥", "mexico"},
	{"NZ", "新西兰 奥克兰 惠灵顿", "new zealand|auckland|wellington"},
	{"SA", "沙特 利雅得 吉达", "saudi arabia|riyadh|jeddah"},
	{"ZA", "南非 约翰内斯堡 开普敦", "south africa|johannesburg|cape town"},
	{"UA", "乌克兰 基辅", "ukraine|kyiv|kiev"},
	{"AR", "阿根廷 布宜诺斯艾利斯", "argentina|buenos aires"},
	{"CL", "智利 圣地亚哥", "chile|santiago"},
	{"CO", "哥伦比亚 波哥大", "colombia|bogota|bogotá"},
	{"LU", "卢森堡", "luxembourg"},
	{"IS", "冰岛 雷克雅未克", "iceland|reykjavik|reykjavík"},
	{"KZ", "哈萨克斯坦 阿拉木图 阿斯塔纳", "kazakhstan|almaty|astana"},
	{"MN", "蒙古国 乌兰巴托", "mongolia|ulaanbaatar"},
	{"PK", "巴基斯坦 卡拉奇 伊斯兰堡", "pakistan|karachi|islamabad"},
	{"NG", "尼日利亚 拉各斯", "nigeria|lagos"},
	{"EG", "埃及 开罗", "egypt|cairo"},
	{"KH", "柬埔寨 金边", "cambodia|phnom penh"},
	{"LA", "老挝 万象", "laos|vientiane"},
	{"MM", "缅甸 仰光", "myanmar|burma|yangon"},
}

func flag(code string) string {
	return string(0x1F1E6+rune(code[0])-'A') + string(0x1F1E6+rune(code[1])-'A')
}

func countryCode(token string) string {
	if len(token) != 2 {
		return ""
	}
	code := strings.ToUpper(token)
	if code == "UK" {
		return "GB"
	}
	if strings.Contains(countryCodes, " "+code+" ") {
		return code
	}
	return ""
}

func RegionFlag(region string) string {
	var first rune
	for _, r := range region {
		if r < 0x1F1E6 || r > 0x1F1FF {
			first = 0
			continue
		}
		if first != 0 {
			return string([]rune{first, r})
		}
		first = r
	}
	region = strings.TrimSpace(region)
	if region == "" {
		return ""
	}
	if code := countryCode(region); code != "" {
		return flag(code)
	}
	tokens := strings.FieldsFunc(region, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	words := " " + strings.ToLower(strings.Join(tokens, " ")) + " "
	for _, names := range regionNames {
		for name := range strings.FieldsSeq(names.chinese) {
			if strings.Contains(region, name) {
				return flag(names.code)
			}
		}
		for name := range strings.SplitSeq(names.english, "|") {
			if strings.Contains(words, " "+name+" ") {
				return flag(names.code)
			}
		}
	}
	for i, t := range tokens {
		code := countryCode(t)
		if code == "" {
			continue
		}
		if (i != 0 || t != code) && strings.Contains(" IN TO IS AS AT BY DO GO IT ME MY NO OR SO UP AM AN BE HE IF OF ON WE ", " "+code+" ") {
			continue
		}
		return flag(code)
	}
	return ""
}

func NodeDisplayName(region, inboundTag, fallback string) string {
	name := strings.TrimSpace(inboundTag)
	if name == "" {
		name = strings.TrimSpace(fallback)
	}
	if f := RegionFlag(region); f != "" && name != "" && !strings.HasPrefix(name, f+" | ") {
		return f + " | " + name
	}
	return name
}

func DisambiguateNames(clients []Client, groups []string) {
	counts := make(map[string]int)
	for _, c := range clients {
		counts[c.Name]++
	}
	// Reserve unique inbound names before adding group and numeric suffixes.
	used := make(map[string]int)
	for name, n := range counts {
		if n == 1 {
			used[name] = 1
		}
	}
	for i, c := range clients {
		if counts[c.Name] == 1 {
			continue
		}
		base := c.Name + " (" + groups[i] + ")"
		name := base
		for used[name] > 0 {
			used[base]++
			name = base + " #" + strconv.Itoa(used[base])
		}
		used[name] = 1
		clients[i].Name = name
	}
}
