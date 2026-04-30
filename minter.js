import { createPublicClient, createWalletClient, http, webSocket, parseGwei, formatGwei } from 'viem'
import { mainnet } from 'viem/chains'
import { privateKeyToAccount } from 'viem/accounts'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import * as dotenv from 'dotenv'
dotenv.config()

// ─── 配置区 ───────────────────────────────────────────────
const CONFIG = {
  // EIP-1559 激活块（不能 mint 这之前的块）
  EIP1559_START: 12965000n,
  
  // capture fee 激活阈值（这个块之前的历史块不需要 fee）
  // 根据 eDMT 协议，历史块暂定到当前块前 100 万块
  // 实际以 eDMT API 返回为准，这里保守估计
  FEE_ACTIVATION_BLOCK: 19000000n,

  // 扫描历史区块的步长（每批查多少块）
  SCAN_BATCH_SIZE: 500n,

  // 最小 burn 阈值（低于这个不值得 mint，节省 gas）
  MIN_BURN_GWEI: 1n,

  // 发交易的 gas 上限（单位 gwei），超过这个就不 mint
  MAX_GAS_PRICE_GWEI: 30n,

  // 状态存储文件
  STATE_FILE: './state.json',

  // 每次扫描间隔（毫秒）
  SCAN_INTERVAL_MS: 2000,
}

// ─── 读取环境变量 ──────────────────────────────────────────
const PRIVATE_KEY = process.env.PRIVATE_KEY
const RPC_HTTP    = process.env.ETH_RPC_HTTP
const RPC_WS      = process.env.ETH_RPC_WS

if (!PRIVATE_KEY || !RPC_HTTP) {
  console.error('❌ 缺少环境变量，请检查 .env 文件')
  process.exit(1)
}

// ─── 初始化客户端 ──────────────────────────────────────────
const account = privateKeyToAccount(PRIVATE_KEY)

const publicClient = createPublicClient({
  chain: mainnet,
  transport: http(RPC_HTTP),
})

const walletClient = createWalletClient({
  chain: mainnet,
  account,
  transport: http(RPC_HTTP),
})

// ─── 状态管理 ──────────────────────────────────────────────
function loadState() {
  if (existsSync(CONFIG.STATE_FILE)) {
    try {
      return JSON.parse(readFileSync(CONFIG.STATE_FILE, 'utf8'))
    } catch { }
  }
  return {
    lastScannedBlock: Number(CONFIG.EIP1559_START),
    mintedBlocks: [],
    totalMinted: 0,
    totalGasSpent: '0',
  }
}

function saveState(state) {
  writeFileSync(CONFIG.STATE_FILE, JSON.stringify(state, null, 2))
}

// ─── 核心：计算区块 burn ────────────────────────────────────
function computeBurn(baseFeePerGas, gasUsed) {
  // floor(baseFeePerGas * gasUsed / 1e9)，单位 gwei
  return (baseFeePerGas * gasUsed) / 1_000_000_000n
}

// ─── 核心：构造 calldata ────────────────────────────────────
function buildCalldata(blockNumber) {
  const payload = JSON.stringify({
    p: 'edmt',
    op: 'emt-mint',
    tick: 'enat',
    blk: blockNumber.toString(),
  })
  return `0x${Buffer.from('data:,' + payload).toString('hex')}`
}

// ─── 核心：检查区块是否已被 mint ────────────────────────────
// 通过查询 eDMT API 判断（有限速，加缓存）
const mintedCache = new Set()

async function isBlockMinted(blockNumber) {
  if (mintedCache.has(blockNumber)) return true
  try {
    const res = await fetch(
      `https://api.edmt.io/v1/block/${blockNumber}`,
      { signal: AbortSignal.timeout(5000) }
    )
    if (!res.ok) {
      // API 限速或不可达，保守返回 false（让后续发交易失败来确认）
      return false
    }
    const data = await res.json()
    const minted = !!data?.owner
    if (minted) mintedCache.add(blockNumber)
    return minted
  } catch {
    return false
  }
}

// ─── 核心：发送 mint 交易 ────────────────────────────────────
async function sendMint(blockNumber, burnGwei) {
  const calldata = buildCalldata(blockNumber)

  console.log(`\n🎯 尝试 mint 区块 #${blockNumber} (burn=${burnGwei} gwei)`)

  try {
    // 检查当前 gas price
    const gasPrice = await publicClient.getGasPrice()
    const gasPriceGwei = gasPrice / 1_000_000_000n
    if (gasPriceGwei > CONFIG.MAX_GAS_PRICE_GWEI) {
      console.log(`⛽ gas 过高 (${gasPriceGwei} gwei > 限制 ${CONFIG.MAX_GAS_PRICE_GWEI} gwei)，跳过`)
      return { success: false, reason: 'gas_too_high' }
    }

    // 发送自转 0 ETH + calldata 的交易
    const hash = await walletClient.sendTransaction({
      to: account.address,        // 发给自己
      value: 0n,                  // 0 ETH
      data: calldata,
      gasPrice: gasPrice,
    })

    console.log(`✅ 交易已广播: ${hash}`)
    console.log(`   等待打包中... (约12秒)`)

    // 等待交易被打包
    const receipt = await publicClient.waitForTransactionReceipt({
      hash,
      timeout: 60_000,
    })

    if (receipt.status === 'success') {
      const gasUsed = receipt.gasUsed
      const gasCost = gasUsed * gasPrice
      console.log(`🎉 成功! 区块 #${blockNumber} 已 mint`)
      console.log(`   Gas 花费: ${formatGwei(gasCost)} gwei (${gasUsed} gas)`)
      return { success: true, hash, gasUsed: gasUsed.toString() }
    } else {
      console.log(`❌ 交易 revert`)
      return { success: false, reason: 'reverted', hash }
    }
  } catch (err) {
    console.log(`❌ 发送失败: ${err.message}`)
    return { success: false, reason: err.message }
  }
}

// ─── 模式一：扫描历史漏网区块 ────────────────────────────────
async function scanHistoricalBlocks(state) {
  const currentBlock = await publicClient.getBlockNumber()
  const scanEnd = currentBlock - 64n // 留64块缓冲，避免 reorg

  let scanned = BigInt(state.lastScannedBlock)
  if (scanned < CONFIG.EIP1559_START) scanned = CONFIG.EIP1559_START

  console.log(`\n📚 历史扫描模式`)
  console.log(`   从块 #${scanned} 扫到 #${scanEnd}`)
  console.log(`   还剩约 ${(scanEnd - scanned).toLocaleString()} 个块未扫`)

  let batchStart = scanned

  while (batchStart < scanEnd) {
    const batchEnd = batchStart + CONFIG.SCAN_BATCH_SIZE > scanEnd
      ? scanEnd
      : batchStart + CONFIG.SCAN_BATCH_SIZE

    console.log(`\n🔍 扫描 #${batchStart} ~ #${batchEnd}...`)

    // 批量拉取区块头
    const blockNums = []
    for (let n = batchStart; n < batchEnd; n += 10n) {
      blockNums.push(n)
    }

    const blocks = await Promise.allSettled(
      blockNums.map(n => publicClient.getBlock({ blockNumber: n }))
    )

    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].status !== 'fulfilled') continue
      const block = blocks[i].value
      if (!block) continue

      const burn = computeBurn(block.baseFeePerGas, block.gasUsed)

      // 跳过 burn 太低的块
      if (burn < CONFIG.MIN_BURN_GWEI) continue

      // 跳过需要 fee 的新块（简化处理，只扫老块）
      if (block.number >= CONFIG.FEE_ACTIVATION_BLOCK) continue

      // 检查是否已被 mint
      const minted = await isBlockMinted(Number(block.number))
      if (minted) {
        process.stdout.write('.')
        continue
      }

      // 发现漏网区块！立刻 mint
      console.log(`\n💎 发现未 mint 区块 #${block.number}! burn=${burn} gwei`)
      const result = await sendMint(block.number, burn)

      if (result.success) {
        state.mintedBlocks.push({
          blockNumber: Number(block.number),
          burnGwei: burn.toString(),
          txHash: result.hash,
          mintedAt: new Date().toISOString(),
        })
        state.totalMinted++
        saveState(state)
      }

      // 稍微等一下，避免 RPC 限速
      await sleep(500)
    }

    batchStart = batchEnd
    state.lastScannedBlock = Number(batchEnd)
    saveState(state)

    await sleep(CONFIG.SCAN_INTERVAL_MS)
  }

  console.log(`\n✅ 历史扫描完成`)
}

// ─── 模式二：实时监听新区块并抢 mint ─────────────────────────
async function watchNewBlocks(state) {
  console.log(`\n⚡ 实时监听模式启动`)
  console.log(`   监听地址: ${account.address}`)
  console.log(`   gas 上限: ${CONFIG.MAX_GAS_PRICE_GWEI} gwei`)

  const unwatch = publicClient.watchBlocks({
    onBlock: async (block) => {
      const blockNum = block.number
      const burn = computeBurn(block.baseFeePerGas, block.gasUsed)

      console.log(`\n📦 新区块 #${blockNum} | burn=${burn} gwei | baseFee=${formatGwei(block.baseFeePerGas)} gwei`)

      if (burn < CONFIG.MIN_BURN_GWEI) {
        console.log(`   burn 太低，跳过`)
        return
      }

      // 新块不需要查 API，直接抢
      const result = await sendMint(blockNum, burn)

      if (result.success) {
        state.mintedBlocks.push({
          blockNumber: Number(blockNum),
          burnGwei: burn.toString(),
          txHash: result.hash,
          mintedAt: new Date().toISOString(),
        })
        state.totalMinted++
        saveState(state)
      }
    },
    onError: (error) => {
      console.error(`❌ 区块监听错误: ${error.message}`)
    },
    transport: RPC_WS ? webSocket(RPC_WS) : http(RPC_HTTP),
  })

  return unwatch
}

// ─── 工具函数 ──────────────────────────────────────────────
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function printStats(state) {
  console.log(`\n📊 运行统计`)
  console.log(`   已 mint 总数: ${state.totalMinted} 张`)
  console.log(`   历史扫描进度: 区块 #${state.lastScannedBlock}`)
  if (state.mintedBlocks.length > 0) {
    console.log(`   最近 mint:`)
    state.mintedBlocks.slice(-3).forEach(b => {
      console.log(`     #${b.blockNumber} | burn=${b.burnGwei} gwei | ${b.mintedAt}`)
    })
  }
}

// ─── 主入口 ────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════')
  console.log('       eNAT Auto Minter v1.0')
  console.log('═══════════════════════════════════════')
  console.log(`钱包地址: ${account.address}`)

  // 检查钱包余额
  const balance = await publicClient.getBalance({ address: account.address })
  console.log(`钱包余额: ${formatGwei(balance / 1_000_000_000n)} gwei (${(Number(balance) / 1e18).toFixed(4)} ETH)`)
  if (balance < parseGwei('0.005')) {
    console.warn('⚠️  余额较低，可能不够支付 gas，请充值')
  }

  const state = loadState()
  printStats(state)

  // 解析命令行参数
  const args = process.argv.slice(2)
  const mode = args[0] || 'both' // history | realtime | both

  // 优雅退出
  let unwatchFn = null
  process.on('SIGINT', () => {
    console.log('\n\n👋 正在退出...')
    if (unwatchFn) unwatchFn()
    printStats(state)
    saveState(state)
    process.exit(0)
  })

  if (mode === 'history') {
    await scanHistoricalBlocks(state)
  } else if (mode === 'realtime') {
    unwatchFn = await watchNewBlocks(state)
    // 保持进程运行
    await new Promise(() => {})
  } else {
    // 两种模式并行
    unwatchFn = await watchNewBlocks(state)
    await scanHistoricalBlocks(state)
    await new Promise(() => {})
  }
}

main().catch(err => {
  console.error('致命错误:', err)
  process.exit(1)
})
