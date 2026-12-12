/** 系统能力里是否允许打开阅读模式。会话分享链接为 false。 */
export function isPaperReadingAllowed(capabilities?: { paperReading?: boolean; accessKind?: string } | null): boolean {
  if (!capabilities) return true;
  if (typeof capabilities.paperReading === 'boolean') return capabilities.paperReading;
  return capabilities.accessKind !== 'session';
}
