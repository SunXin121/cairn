// Message IDs are an API used by chrome.i18n: brand display text only.
export function brandMessages(messages) {
  return Object.fromEntries(Object.entries(messages).map(([key, value]) => [key, {
    ...value,
    message: value.message.replaceAll('EdgeEver', 'Cairn'),
  }]))
}
