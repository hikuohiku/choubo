// 青色申告決算書（一般用・令和8年分以降用）の科目と行番号。
// https://www.nta.go.jp/taxes/shiraberu/shinkoku/yoshiki/01/shinkokusho/pdf/r08/10.pdf

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const
export type AccountType = (typeof ACCOUNT_TYPES)[number]

export const OWNER_DRAWINGS = '事業主貸'
export const OWNER_CONTRIBUTIONS = '事業主借'
export const CAPITAL = '元入金'

export const SALES = '売上（収入）金額'
export const HOUSEHOLD = '家事消費等'
export const MISC_INCOME = '雑収入'
export const REVENUE_LINES = [SALES, HOUSEHOLD, MISC_INCOME]

export const OPENING_STOCK = '期首商品（製品）棚卸高'
export const PURCHASES = '仕入金額'
export const CLOSING_STOCK = '期末商品（製品）棚卸高'
export const ALLOWANCE_REVERSAL = '貸倒引当金（繰戻額）'
export const FAMILY_SALARY = '専従者給与'
export const ALLOWANCE_PROVISION = '貸倒引当金（繰入額）'

/** 経費のうち、様式に科目名が印刷されている行（行番号 → 科目名）。 */
export const EXPENSE_LINES: [number, string][] = [
  [8, '租税公課'],
  [9, '荷造運賃'],
  [10, '水道光熱費'],
  [11, '旅費交通費'],
  [12, '通信費'],
  [13, '広告宣伝費'],
  [14, '接待交際費'],
  [15, '損害保険料'],
  [16, '修繕費'],
  [17, '消耗品費'],
  [18, '減価償却費'],
  [19, '福利厚生費'],
  [20, '給料賃金'],
  [21, '外注工賃'],
  [22, '利子割引料'],
  [23, '地代家賃'],
  [24, '貸倒金'],
  [31, '雑費'],
]
/** 経費のうち、科目名を自分で書く空欄の行番号。 */
export const BLANK_EXPENSE_LINES = [25, 26, 27, 28, 29, 30]

export const ASSET_LINES = [
  '現金',
  '当座預金',
  '定期預金',
  'その他の預金',
  '受取手形',
  '売掛金',
  '有価証券',
  '棚卸資産',
  '前払金',
  '貸付金',
  '建物',
  '建物附属設備',
  '機械装置',
  '車両運搬具',
  '工具器具備品',
  '土地',
]
export const LIABILITY_LINES = ['支払手形', '買掛金', '借入金', '未払金', '前受金', '預り金', '貸倒引当金']

type Seed = { name: string; type: AccountType; statement_line: string }
const seed = (type: AccountType, name: string, statement_line = name): Seed => ({ name, type, statement_line })

export const DEFAULT_ACCOUNTS: Seed[] = [
  ...ASSET_LINES.map((line) => (line === 'その他の預金' ? seed('asset', '普通預金', line) : seed('asset', line))),
  ...LIABILITY_LINES.map((line) => seed('liability', line)),
  seed('equity', OWNER_DRAWINGS),
  seed('equity', OWNER_CONTRIBUTIONS),
  seed('equity', CAPITAL),
  seed('revenue', '売上高', SALES),
  seed('revenue', HOUSEHOLD),
  seed('revenue', MISC_INCOME),
  seed('revenue', '貸倒引当金戻入', ALLOWANCE_REVERSAL),
  seed('expense', '期首商品棚卸高', OPENING_STOCK),
  seed('expense', '仕入高', PURCHASES),
  seed('expense', '期末商品棚卸高', CLOSING_STOCK),
  ...EXPENSE_LINES.map(([, line]) => seed('expense', line)),
  seed('expense', FAMILY_SALARY),
  seed('expense', '貸倒引当金繰入', ALLOWANCE_PROVISION),
]
