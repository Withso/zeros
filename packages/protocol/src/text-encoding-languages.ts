/** What the letters of a language look like, to tell encodings apart. The numbers are how often a letter
 * stands in running text, in percent. A pattern says where it stands: `_` is the letter, a space the edge
 * of the word. A letter without a pattern stands anywhere. */
type Letter = number | [percent: number, place: RegExp];

const CONSONANT = "bcdfghjklmnpqrstvwxz";
const NOT_S = /_(?!s )/;
const NOT_IU = /[^i]_[^iu]/;
const TONED = /[aăâeêioôơuưy]_/;

export const LATIN_LANGUAGES: Record<string, Record<string, Letter>> = {
  french: {
    é: 1.5, à: [0.49, /[ ljç]_ /], è: [0.27, /[^aeué ]_(?:(?:[bcdfgjlmnprstvz]{1,2}|qu|ch|gn|gu|th)e|s )/],
    ê: [0.22, /[^aeiouy]_[tmcnlpvs]/], ç: [0.09, /_[aouâ]/], û: [0.06, /[dmr]_ |[msq]_r|[aofl]_t|[ro]_l|b_c|e_n|_[mt]es? /], ù: [0.06, / o_ /],
    â: [0.05, /(?: h|ch|g| p| b|pl|é|m|l)_t|(?: [hmpr]|ch)_l|_(?:ch|cre|cl|g[ei]|mes? |mer|nes? |ni?er|bl|pe|ill)/], î: [0.05, / _l|[aoupg]_t|a_[nc]|d_[nm]e|b_m/], ô: 0.05, œ: [0.05, /_[ui]/], ï: [0.05, /[aou]_[bcdfgklmnpqrstvze]/],
    ë: [0.05, /[aeiou]_/], æ: [0.01, /_[ ct]/], ÿ: 0.01, ü: 0.01,
  },
  german: { ä: 0.58, ö: 0.44, ü: 1, ß: [0.31, /[aeiouyäöü]_/], é: 0.01 },
  spanish: { á: 0.5, é: 0.43, í: [0.73, NOT_IU], ó: 0.83, ú: 0.17, ü: [0.05, /g_/], ñ: [0.31, /[aeiouáéíóú ]_[aeiouáéíóú]/] },
  portuguese: {
    ã: [0.73, /_[oe]|[hmçl]_s? | ir_ /], ç: [0.53, /_[aouãõáóôú]/], á: 0.4, é: 0.34, ê: [0.45, /[^i ]_[mstx]|g_m|_n|[cbrvdl]_ /], í: [0.3, NOT_IU], ó: 0.3,
    ô: 0.1, õ: [0.1, /_es |p_em? /], ú: 0.2, â: [0.1, /_(?:n[cgdt]|ns[aiou]|ni[mo]|nu|m[bp]|mi[dc]|rv)|[ct]_ma/], à: [0.1, / _s? /], ü: 0.03,
  },
  italian: {
    à: [0.64, /[tilrds]_ /], è: [0.26, /(?: |io|ff|ch|[tn])_ /], é: [0.1, /_ /], ì: [0.05, /[sldcngr]_ /], ò: [0.06, /(?:ci|pu|[bcdfglmnprstvz])_ /],
    ù: [0.17, /[itbsgvlr]_ /], í: [0.03, NOT_IU], ó: 0.02,
  },
  dutch: { ë: [0.1, /[aeio]_/], ï: [0.05, /[aeo]_[nesbt]/], é: 0.1, è: [0.05, /[chipr]_[mnr ]/], ö: 0.03, ü: 0.03, ó: 0.03, ê: [0.02, /_t/] },
  catalan: {
    à: [0.5, new RegExp(`_[${CONSONANT} ]`)], è: [0.4, /(?:[bcdfghlmnpqrstvxz]_[bcdfglmnprstvxz ]|i_n[cts])/], é: 0.4, í: [0.4, NOT_IU], ï: [0.05, /[aeiou]_[bcdfglmnprstvxz ]/],
    ó: 0.5, ò: [0.2, /[^aeiou ]_[bcdfglmnpqrstvx ]/], ú: 0.1, ü: 0.05, ç: [0.1, /_[aouà ]/],
  },
  swedish: { å: 1.34, ä: 1.8, ö: 1.31, é: 0.05 },
  danish: { æ: [0.87, /_[bdfgjklmnprstv]|[tlrkn]_ /], ø: [0.94, /_[bcdfghjklmnprstvwy]|(?: [bdklrst]|lj|m|[ms]s|[kfs]l|[dfkst]r| bod)_ |_e[nrt]? /], å: 1.19, é: 0.05 },
  finnish: { ä: 3.58, ö: 0.44, å: 0.01, š: 0.01, ž: 0.01 },
  estonian: { ä: 1.4, ö: 0.4, ü: 0.6, õ: [1, new RegExp(`[ ${CONSONANT}õ]_[a-zõ]`)], š: 0.03, ž: 0.03 },
  icelandic: {
    ð: [4.39, /[^ bcdfghjklmnpqstvwxz]_/], á: 1.8, é: 0.65, í: 1.57, ó: 0.99, ö: 0.78, þ: [1.46, / _|[aeiouáéíóúýæö]_/], ú: 0.61, ý: 0.23, æ: 0.87,
  },
  polish: {
    ą: [0.7, /[^ ]_/], ć: [0.74, /[^ ]_ | _[wm]|[^ ]_[ln]/], ę: [1.04, /[^ ]_/], ł: 2.11, ń: [0.36, /[aeiouyóąę]_[^aeiouyóąę]/], ó: 1.14, ś: 0.81,
    ź: 0.08, ż: 0.71,
  },
  czech: {
    á: 0.87, č: [0.46, NOT_S], ď: [0.05, /_[aouáóúkmn ]/], é: 0.63, ě: [1.22, /[bpvfmdtn]_/], í: 1.64, ň: [0.05, /_[ aoukns]/], ó: 0.03,
    ř: [0.38, /_[aeiouyáéíóúýěůňčnk ]/], š: 0.69, ť: [0.05, /_[ aouks]/], ú: 0.05, ů: [0.2, /[^ aeiou]_/], ý: 1, ž: 0.72,
  },
  slovak: {
    á: 1.2, ä: [0.05, /[mpbv]_/], č: [0.8, NOT_S], ď: [0.1, /_[aouáóúkmnaš ]/], é: 0.9, í: 1, ĺ: [0.02, /[bhkmstv]_[bhkpžnt]/], ľ: [0.4, /_[^eiéí]/], ň: [0.1, /_[ aoukns]/],
    ó: 0.1, ô: 0.2, ŕ: [0.02, /[vtkhmpcs]_[bnkzčmtlž]/], š: 0.7, ť: 0.6, ú: 0.7, ý: 1, ž: 0.8,
  },
  hungarian: { á: 3.4, é: 3.3, í: 0.5, ó: 0.9, ö: 1, ő: 0.85, ú: 0.3, ü: 0.6, ű: [0.2, /[^ ]_/] },
  romanian: { ă: [3, /[^ ]_[^aeo]/], â: [0.6, /[^ ]_[nmrtuiv]/], î: [0.8, / _|[ne]_/], ş: 1, ţ: 0.95 },
  croatian: { č: [0.95, NOT_S], ć: 0.6, đ: 0.25, š: 0.85, ž: 0.55 },
  slovenian: { č: [1.48, NOT_S], š: 1, ž: 1 },
  albanian: { ë: 4, ç: 0.3 },
  turkish: {
    ç: 1.16, ğ: [1.12, /[aeıioöuü]_/], ı: 5.11, İ: 0.2, ö: 0.78, ş: 1.78, ü: 1.85, â: 0.03, î: 0.02, û: 0.02,
  },
  lithuanian: { ą: 0.4, č: 0.4, ę: 0.3, ė: [1.4, /[^ ]_/], į: 0.6, š: 1.3, ų: [1.3, /_ |i_/], ū: 0.5, ž: 0.8 },
  latvian: { ā: 3.9, č: 0.1, ē: 1.8, ģ: 0.2, ī: 1.6, ķ: 0.2, ļ: 0.4, ņ: 0.4, š: 1, ū: 0.5, ž: 0.2 },
  vietnamese: { ă: [0.7, /_[cmnpt\u0300-\u0323]/], â: [1, /_[cmnptuy\u0300-\u0323]/], đ: 2, ê: 1.3, ô: 1.3, ơ: 1.2, ư: 1.7, á: 0.5, à: 1, é: 0.1, è: 0.1, í: 0.2, ó: 0.5, ú: 0.3, ù: 0.2, "\u0300": [1, TONED], "\u0301": [1.5, TONED], "\u0303": [0.5, TONED], "\u0309": [0.7, TONED], "\u0323": [1.5, TONED] },
  esperanto: { ĉ: 0.6, ĝ: 0.6, ĥ: 0.03, ĵ: 0.1, ŝ: 0.4, ŭ: [0.6, /[aeo]_/] },
  maltese: { ċ: 0.7, ġ: 1, ħ: 2, ż: 0.8, à: [0.2, /_ /] },
  welsh: { ŵ: [0.3, /[dgbn]_|_[rn]/], ŷ: 0.1, â: 0.2, ê: 0.1, î: 0.1, ô: 0.2, û: 0.1, ï: 0.05 },
};

/** The languages Windows-1252 was made for. */
export const WESTERN = ["french", "german", "spanish", "portuguese", "italian", "dutch", "catalan", "swedish", "danish", "finnish"];
const CENTRAL = ["polish", "czech", "slovak", "hungarian", "romanian", "croatian", "slovenian", "albanian", "german"];
const BALTIC = ["lithuanian", "latvian", "estonian", "german", "swedish", "danish", "finnish"];

/** The languages with Latin letters that people write in each encoding. The other encodings have French at most. */
export const WRITTEN_IN: Record<string, string[]> = {
  "windows-1252": [...WESTERN, "icelandic", "estonian", "albanian"], "iso-8859-15": [...WESTERN, "icelandic", "estonian", "albanian"], macintosh: [...WESTERN, "icelandic"],
  "windows-1250": CENTRAL, "iso-8859-2": CENTRAL, "iso-8859-16": [...CENTRAL, "french", "italian"],
  "windows-1257": BALTIC, "iso-8859-13": BALTIC, "iso-8859-4": BALTIC, "iso-8859-10": [...BALTIC, "icelandic"],
  "windows-1254": ["turkish", ...WESTERN], "windows-1258": ["vietnamese", "french"], "iso-8859-3": ["esperanto", "maltese"], "iso-8859-14": ["welsh", ...WESTERN],
};

/** The letters of other alphabets, the most frequent first. */
export const ALPHABETS: Record<string, string> = {
  russian: "оеаинтсрвлкмдпуяыьгзбчйхжшюцщэфъё",
  ukrainian: "оанивіетрсклудмпзяьбгчйхжшюцєщфїґ",
  bulgarian: "аиоетнрсвлкдпмзгяъубчщжцхшюйфь",
  serbian: "аиоенсрјтудквлмпзгбчшжћцхфђџљњ",
  greek: "αοιετνσηυρπκμλςωίάγόέδήχύθφώβξζψϊϋΐΰ",
  hebrew: "יוהלארתבשמםנדקחפכןטגעצזסךףץ",
  arabic: "اليمنروتبةعدسفهكقحجشطصأخىذءضإزئغثظآؤ",
  thai: "านรอกเงมยลวดทสตัะปบคี่้หแจพชขใ์ไ็โผิืุู๊๋ธณศษซฐฎฏญถฉฝฟภฮฬฆฌๆฯำฤ๑๒๓๔๕๖๗๘๙๐",
};

/** Letters that only stand in one place of a word. */
export const ENDINGS = { only: "ςךםןףץىة", never: "σכמנפצ" };

/** The characters that make up about half of any text in these languages. */
export const FREQUENT = {
  simplified: "的一是不了在人有我他这中大来上国个到说们为子和你地出道也时年得就那要下以生会自着去之过家学对可里后小么心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样现分将外但身些与高意进把法此实回二理美点月明其种声全工己话儿者向情部正名定女问力机给等几很业最间新什打便位因重被走电四第门相次东政海口使教西再平真听世气信北少关并内加化由却代军产入先山五太水万市眼体别处总才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王果亲界及今京务制解各任至清物台象记边共风战干接它许八特觉望直服毛林题建南度统色字请交爱让认算论百吃义科怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父强步完革深区即求品士转量空甚众技轻程告江语英基派满式李息写呢识极令黄德收脸钱党倒未持取设始版双历越史商千片容研像找友孩站广改议形委早房音火际则首单据导影失拿网香似斯专石若兵弟谁校读志飞观争究包组造落视济喜离虽坏录登码密置参数类型文件错误默认启用禁止删除保存取消确定输入输出显示语言用户名称编号价格地址电话姓",
  japanese: "日一国人年大十二本中長出三時行見月分後前生五間上東四今金九入学高円子外八六下来気小七山話女北午百書先名川千水半男西電校語土木聞食車何南万毎白天母火右読友左休父雨曜会的者方合事新場定用発作実対立動全性体度回最自社地理手力部関法政業同内化意思当通数開主代目問明現物相変心安原要不成表民連記機面強取公野信期家近報告示設保存更追加処削除係確認選択称番号文字注使必次説持以応始終了情画像検索送受接続完失敗値型列指参照初無有正常",
  traditional: "的一是不了在人有我他這中大來上國個到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡後小麼心多天而能好都然沒日於起還發成事只作當想看文無開手十用主行方又如前所本見經頭面公同三已老從動兩長知民樣現分將外但身些與高意進把法此實回二理美點月明其種聲全工己話兒者向情部正名定女問力機給等幾很業最間新什打便位因重被走電四第門相次東政海口使教西再平真聽世氣信北少關並內加化由卻代軍產入先山五太水萬市眼體別處總才場師書比住員九笑性通目華報立馬命張活難神數件安表原車白應路期叫死常提感金何更反合放做系計或司利受光王果親界及今京務制解各任至清物台象記邊共風戰接它許八特覺望直服林題建南度統色字請交愛讓認算論百義科怎元社術結六功指思非流每青管連遠資隊帶花快條院變聯言權往展該領傳近留紅治決周保達辦運半候七必城強步完深區即求品轉量空眾技輕程告語英基滿式息寫識極令收錢持取設始版雙歷商千片容像找友站廣改議形房音火際則首單據導影失網專校讀觀爭組造視離錄登碼密置參類型檔案錯誤預啟停刪除存確輸顯示戶稱編號價格址姓",
  korean: "이다는을의에가고하지기도리사한로은를들어그아서해시자나대있인일정부것수보만라과전으적주상제원여러게장니면구소성없공우와말생모마세관경동치비조물저안거시유었았선년오국운였더세미연용연학요습입까신호분합무내방개지각된등실발중단설때람간회진현위민남했본행음식드려히래체스계업바른결타르트정파당문건화법통야심름럼할될금살작권예포네두던집속명림데반녕변추력키버터크표출록확취목양온외추점번증열못같받며노영품불류군청차후함월략매터의견초토임편록",
};
