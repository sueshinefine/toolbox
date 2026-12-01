// 无第三方依赖的 ZIP 打包：图片本身已是压缩数据，采用 STORE（不压缩）模式写入，
// 解压软件按标准 ZIP 结构读取，避免对 JPEG/WebP 二次 deflate 徒增体积。

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)
  const day =
    ((Math.max(1980, date.getFullYear()) - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate()
  return { time, day }
}

/**
 * 将 [{ name, blob }] 打包为 ZIP Blob。
 * 文件名使用 UTF-8 编码并置位通用标志 bit 11，中文文件名可被主流解压软件正确识别。
 * 条目写入时直接复用原始 Blob（不再保留完整字节副本），避免内存峰值翻倍。
 * @param {{ name: string, blob: Blob }[]} entries
 * @param {{ onProgress?: (done: number, total: number) => void }} [options]
 */
export async function buildZip(entries, { onProgress } = {}) {
  if (entries.length > 0xffff) throw new Error('ZIP 条目过多，上限 65535 个')
  const encoder = new TextEncoder()
  const now = dosDateTime(new Date())
  const parts = []
  const central = []
  let offset = 0

  for (const [index, entry] of entries.entries()) {
    const nameBytes = encoder.encode(entry.name)
    // CRC 必须整份读取，但这份字节只在当前条目内有效，不再放进 parts
    const data = new Uint8Array(await entry.blob.arrayBuffer())
    if (data.length > 0xffffffff) throw new Error('单个文件超过 4GB，暂不支持打包')
    const crc = crc32(data)

    // 本地文件头（30 字节定长 + 文件名）
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true) // 签名
    local.setUint16(4, 20, true) // 解压所需版本 2.0
    local.setUint16(6, 0x0800, true) // 标志：UTF-8 文件名
    local.setUint16(8, 0, true) // 方法：STORE
    local.setUint16(10, now.time, true)
    local.setUint16(12, now.day, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, data.length, true) // 压缩后大小
    local.setUint32(22, data.length, true) // 原始大小
    local.setUint16(26, nameBytes.length, true)
    local.setUint16(28, 0, true) // 扩展字段长度
    parts.push(new Uint8Array(local.buffer), nameBytes, entry.blob)

    // 中央目录条目（46 字节定长 + 文件名）
    const dir = new DataView(new ArrayBuffer(46))
    dir.setUint32(0, 0x02014b50, true)
    dir.setUint16(4, 20, true) // 创建版本
    dir.setUint16(6, 20, true) // 解压所需版本
    dir.setUint16(8, 0x0800, true)
    dir.setUint16(10, 0, true)
    dir.setUint16(12, now.time, true)
    dir.setUint16(14, now.day, true)
    dir.setUint32(16, crc, true)
    dir.setUint32(20, data.length, true)
    dir.setUint32(24, data.length, true)
    dir.setUint16(28, nameBytes.length, true)
    // 30..41：扩展/注释/磁盘/属性均为 0
    dir.setUint32(42, offset, true) // 本地头偏移
    central.push(new Uint8Array(dir.buffer), nameBytes)

    offset += 30 + nameBytes.length + data.length
    if (onProgress) onProgress(index + 1, entries.length)
    // 条目之间让出主线程，避免大批量打包时界面卡死
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0)

  // 中央目录结束记录（22 字节）
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, centralSize, true)
  end.setUint32(16, offset, true)

  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], {
    type: 'application/zip'
  })
}