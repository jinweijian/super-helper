const PHONE = /(?<![\d])(?:\+86[ \t-]?)?1[3-9]\d(?:[ \t-]?\d){8}(?!\d)/g;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const NAME_IN_LIST = /^[ \t\u3000]*(?<name>[\p{Script=Han}·]{2,8})[ \t\u3000,，:：]+(?=(?:\+86[ \t-]?)?1[3-9]\d(?:[ \t-]?\d){8}(?!\d))/gmu;
const NAME_FIELD = /(?:姓名|真实姓名|学员姓名)["'”’]?[ \t]*[:：][ \t]*["'“‘]?(?<name>[\p{Script=Han}·]{2,8})(?=$|[\s"'”’，,。；;、）)])/gu;
const FIELD_LABELS = new Set(['用户名', '手机号', '手机号码', '电话号码', '联系方式', '学员姓名', '真实姓名']);

export function createConversationRedactor(messages: Iterable<string>): (text: string) => string {
  const names = new Set<string>();
  const phones = new Set<string>();
  for (const body of messages) {
    for (const pattern of [NAME_IN_LIST, NAME_FIELD]) {
      for (const match of body.matchAll(pattern)) {
        const name = match.groups?.name;
        if (name && !FIELD_LABELS.has(name)) names.add(name);
      }
    }
    for (const match of body.matchAll(PHONE)) phones.add(phoneDigits(match[0]));
  }

  const namePlaceholders = placeholders(names, '姓名');
  const phonePlaceholders = placeholders(phones, '手机号');
  const namesByLength = [...names].sort((left, right) => right.length - left.length);
  // Names only contain Han characters and the middle dot.
  const namePattern = names.size ? new RegExp(namesByLength.join('|'), 'gu') : undefined;
  return (text) => {
    let safe = text
      .replace(PHONE, (phone) => phonePlaceholders.get(phoneDigits(phone)) ?? '[手机号]')
      .replace(EMAIL, '[邮箱]');
    if (namePattern) safe = safe.replace(namePattern, (name) => namePlaceholders.get(name)!);
    return safe;
  };
}

export function redactConversationPayload<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactConversationPayload(entry, redact)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key, redactConversationPayload(entry, redact),
  ])) as T;
}

function phoneDigits(phone: string): string {
  return phone.replace(/\D/g, '').slice(-11);
}

function placeholders(values: Set<string>, label: string): Map<string, string> {
  return new Map([...values].map((value, index) => [value, '[' + label + (values.size > 1 ? index + 1 : '') + ']']));
}
