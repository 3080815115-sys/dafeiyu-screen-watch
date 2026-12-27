/**
 * 用户版看屏上下文。
 * 默认不读取任何人设正本，也不读取记忆目录。
 * 不假定桌宠和用户平时在 QQ 上用的角色已经是同一个人。
 * 用户之后若要把人设或记忆接上，由用户自己配置，插件不预填别人的内容。
 */
export async function buildSharedContext() {
  return { text: '', personaChars: 0, memorySource: 'not-attached', memoryCount: 0, relatedCount: 0 }
}
