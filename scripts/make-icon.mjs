// 由 build/icon.svg 生成 build/icon.png（1024）和 build/icon.icns。
// 用法：npx electron scripts/make-icon.mjs（需要 macOS 的 sips / iconutil）
import { app, BrowserWindow } from 'electron'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const build = join(dirname(fileURLToPath(import.meta.url)), '..', 'build')
const svg = readFileSync(join(build, 'icon.svg'), 'utf8')
const png = join(build, 'icon.png')

app.dock?.hide()
// ESM 入口在加载完成前不会触发 ready，所以不能在顶层 await app.whenReady()
async function main() {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false })
  await win.loadURL('about:blank')
  // 在页面里把 SVG 画到 canvas 上导出，保留透明背景
  const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1024
      canvas.getContext('2d').drawImage(img, 0, 0, 1024, 1024)
      resolve(canvas.toDataURL('image/png'))
    }
    img.onerror = () => reject(new Error('SVG 加载失败'))
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(${JSON.stringify(svg)})
  })`)
  writeFileSync(png, Buffer.from(dataUrl.split(',')[1], 'base64'))

  const iconset = join(build, 'icon.iconset')
  rmSync(iconset, { recursive: true, force: true })
  mkdirSync(iconset)
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const px = String(size * scale)
      const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`
      execFileSync('sips', ['-z', px, px, png, '--out', join(iconset, name)], { stdio: 'ignore' })
    }
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(build, 'icon.icns')])
  rmSync(iconset, { recursive: true, force: true })
  console.log('已生成 build/icon.png 与 build/icon.icns')
  app.quit()
}

app.whenReady().then(main).catch((err) => {
  console.error(err)
  app.exit(1)
})
