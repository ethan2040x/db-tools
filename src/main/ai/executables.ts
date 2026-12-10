import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 从 Dock 启动的 macOS 应用拿不到 shell 里的 PATH，这里补上常见的安装目录 */
function searchDirs(): string[] {
  const home = homedir()
  const fromEnv = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const common = [
    join(home, '.local/bin'),
    join(home, '.claude/local'),
    join(home, '.gemini/bin'),
    join(home, '.npm-global/bin'),
    join(home, '.bun/bin'),
    join(home, '.volta/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  return [...new Set([...fromEnv, ...common])]
}

/**
 * 查找本机的命令行程序。override 为用户在设置里填写的路径（必须是可执行文件的绝对路径）；
 * 留空时在 PATH 和常见安装目录里按名字查找。找不到返回 undefined。
 */
export function findExecutable(name: string, override?: string): string | undefined {
  const custom = override?.trim()
  if (custom) {
    const path = custom.startsWith('~/') ? join(homedir(), custom.slice(2)) : custom
    return isAbsolute(path) && isExecutable(path) ? path : undefined
  }
  for (const dir of searchDirs()) {
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/** 给子进程用的环境变量：继承当前环境，补全 PATH，并按设置注入代理 */
export function childEnv(proxy?: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, PATH: searchDirs().join(delimiter) }
  if (proxy) {
    env.HTTPS_PROXY = proxy
    env.HTTP_PROXY = proxy
    env.https_proxy = proxy
    env.http_proxy = proxy
  }
  return env
}
