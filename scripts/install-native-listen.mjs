/**
 * 把桌宠窗口原生收音装进用户自己的 dsh-pet。
 * 只在用户安装本插件时使用。会先备份将要改动的文件。
 * 收音只跟随麦克风开关：实时陪伴关掉、麦克风仍开时继续听；麦克风关掉才停止。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const bundled = path.join(here, '..', 'native', 'pet-native-call.js')
const SCRIPT_TAG = '<script src="./pet-native-call.js"></script>'

export function findPetHelperDirs(profileDir) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const roots = []
  if (profileDir) roots.push(profileDir)
  else roots.push(path.join(home, 'profiles', 'desktop'))
  const found = []
  for (const root of roots) {
    const dir = path.join(root, 'node_modules', 'dsh-pet', 'runtime', 'electron-helper')
    if (fs.existsSync(path.join(dir, 'index.html')) && !found.includes(dir)) found.push(dir)
  }
  return found
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

export function installNativeListen(helperDir) {
  const htmlPath = path.join(helperDir, 'index.html')
  const jsPath = path.join(helperDir, 'pet-native-call.js')
  if (!fs.existsSync(htmlPath)) return { ok: false, reason: 'index.html missing', helperDir }
  if (!fs.existsSync(bundled)) return { ok: false, reason: 'bundled native script missing' }

  const html = fs.readFileSync(htmlPath, 'utf8')
  const bundledJs = fs.readFileSync(bundled)
  const sameJs = fs.existsSync(jsPath) && fs.readFileSync(jsPath).equals(bundledJs)
  const hasTag = html.includes('pet-native-call.js')
  if (sameJs && hasTag) return { ok: true, changed: false, helperDir }

  const backupDir = path.join(helperDir, 'backup-screen-watch-native-' + stamp())
  fs.mkdirSync(backupDir, { recursive: true })
  fs.copyFileSync(htmlPath, path.join(backupDir, 'index.html'))
  if (fs.existsSync(jsPath)) fs.copyFileSync(jsPath, path.join(backupDir, 'pet-native-call.js'))

  if (!sameJs) fs.writeFileSync(jsPath, bundledJs)
  if (!hasTag) {
    let next = html
    if (next.includes('</body>')) next = next.replace('</body>', '    ' + SCRIPT_TAG + '\n  </body>')
    else next = next + '\n' + SCRIPT_TAG + '\n'
    fs.writeFileSync(htmlPath, next)
  }
  return { ok: true, changed: true, helperDir, backupDir }
}

export function installNativeListenForProfile(profileDir) {
  const dirs = findPetHelperDirs(profileDir)
  if (!dirs.length) return [{ ok: false, reason: 'dsh-pet runtime not found' }]
  return dirs.map((dir) => installNativeListen(dir))
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const profileDir = process.argv[2] || ''
  const results = installNativeListenForProfile(profileDir)
  for (const r of results) console.log(JSON.stringify(r))
  if (results.some((r) => !r.ok)) process.exit(1)
}
