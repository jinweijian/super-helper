const SQL_REFERENCE = /\b(?:SQL|SELECT|SHOW)\b|(?:查询|排查)(?:语句|脚本)|(?:只读|可执行)查询/iu;
const QUERY_ARTIFACT = /SQL|查询语句|查询脚本|排查脚本|语句|脚本/iu;
const DELIVERED_ARTIFACT = new RegExp([
  '已(?:经)?[^，,。；！？\\n]{0,40}(?:附上|提供|给出|准备好|生成|写好|交付|写进|整理好)[^，,。；！？\\n]{0,20}(?:SQL|查询语句|查询脚本|排查脚本|语句|脚本)',
  '(?:以下|下列|如下|下面)[^，,。；！？\\n]{0,20}(?:SQL|查询语句|查询脚本|排查脚本|语句|脚本)',
  '(?:SQL|查询语句|查询脚本|排查脚本|语句|脚本)[^，,。；！？\\n]{0,20}(?:可以|可直接|就能|已经|已)(?:直接)?(?:执行|发给|发送|交给|使用|运行)',
  '(?:完整|全部|所有|全套)[^，,。；！？\\n]{0,10}(?:SQL|查询语句|查询脚本|排查脚本|语句|脚本)',
  '(?:两|三|四|五|几|多)组[^，,。；！？\\n]{0,10}(?:SQL|查询语句|查询脚本|排查脚本|语句|脚本)',
].join('|'), 'iu');
const COMPLETENESS = /完整|全部|所有|每一步|每步|整套|全量|(?:两|三|四|五|几|多)组|都/u;
const COMPLETENESS_REQUEST = /完整|全部|所有|每一步|每步|整套|全量|(?:两|三|四|五|几|多)组|都发|都给|一并|一起/u;

export function mentionsSql(text: string): boolean {
  return SQL_REFERENCE.test(text);
}

/** 用户要求一次性拿到全部查询或完整排查步骤。 */
export function requestsCompleteDelivery(text: string): boolean {
  return mentionsSql(text) && COMPLETENESS_REQUEST.test(text);
}

/** 正文中声称查询附件已经交付、可以执行或已经完整。 */
export function assertsSqlDelivery(text: string): boolean {
  return DELIVERED_ARTIFACT.test(text);
}

export function assertsCompleteQueryDelivery(text: string): boolean {
  return COMPLETENESS.test(text) && assertsSqlDelivery(text);
}

/** 去掉声称查询附件已经交付、可以执行或已经完整的分句，保留同一句里独立的业务事实。 */
export function withoutSqlDeliveryClaims(text: string): string {
  const kept: string[] = [];
  for (const sentence of text.split(/(?<=[。！？；;\n])/u).filter((part) => part.trim())) {
    if (!QUERY_ARTIFACT.test(sentence)) {
      kept.push(sentence);
      continue;
    }
    const clauses = sentence.split(/(?<=[，,])/u).filter((part) => part.trim());
    const firstDelivery = clauses.findIndex((clause) => QUERY_ARTIFACT.test(clause) && DELIVERED_ARTIFACT.test(clause));
    if (firstDelivery < 0) {
      kept.push(sentence);
      continue;
    }
    if (firstDelivery > 0) kept.push(clauses.slice(0, firstDelivery).join(''));
  }
  return kept.join('').trim().replace(/[，,；;]\s*$/u, '。');
}
