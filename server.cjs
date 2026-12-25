const {createServer} = require('node:http')
const {createReadStream, mkdirSync, readFileSync, readdirSync, statSync} = require('node:fs')
const {mkdir, rename, rm, writeFile, readFile} = require('node:fs/promises')
const {resolve, join} = require('node:path')
const {Readable} = require('node:stream')
const {randomBytes} = require('node:crypto')
const {upgradePage} = require('./upgrade-page.cjs')

const page = upgradePage(readFileSync(process.env.TREE_PAGE || join(__dirname, 'index.html'), 'utf8').replace(/\r\n/g, '\n'))
const storage = resolve(process.env.GIFT_DATA_DIR || join(__dirname, 'gift-data'))
const MB = 1024 * 1024
const maxTotal = 40 * MB
const maxRequest = maxTotal + 65536
const quota = 750 * MB
const giftId = /^[a-f0-9]{32}$/
const colors = ['silver','green','pink','blue','purple','gold']
const ornaments = ['gingerbread','hat','star','gift','candy','bell','snow','sock']
const mimeTypes = ['image/jpeg','image/png','image/webp','video/mp4','video/webm']
mkdirSync(storage, {recursive:true})
let used = 0
for (const entry of readdirSync(storage)) {
  if (!giftId.test(entry)) continue
  const folder = join(storage, entry)
  for (const name of readdirSync(folder)) used += statSync(join(folder,name)).size
}
let inFlight = 0
const writeAttempts = new Map()

function json(res, status, data) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
  res.end(JSON.stringify(data))
}

function verifiedMime(type, bytes) {
  switch (type) {
    case 'image/jpeg': return bytes.subarray(0,3).equals(Buffer.from([255,216,255]))
    case 'image/png': return bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    case 'image/webp': return bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP'
    case 'video/mp4': return bytes.toString('ascii',4,8) === 'ftyp'
    case 'video/webm': return bytes.subarray(0,4).equals(Buffer.from([26,69,223,163]))
    default: return false
  }
}

function invalid(message = '装饰或祝福格式有误，请刷新后重试。') {
  return Object.assign(new Error(message), {status:400})
}

async function parseGift(form) {
  const raw = form.get('gift')
  if (typeof raw !== 'string' || raw.length > 30000) throw invalid()
  let data
  try { data = JSON.parse(raw) } catch { throw invalid() }
  if (data?.version !== 1 || !colors.includes(data.color) ||
      !Array.isArray(data.decorations) || data.decorations.length > 150) throw invalid()
  const decorations = []
  const files = []
  let total = 0
  for (const item of data.decorations) {
    if (!item || ![item.x,item.y,item.scale].every(Number.isFinite)) throw invalid()
    const position = {
      x:Math.max(0,Math.min(1,item.x)),
      y:Math.max(0,Math.min(1,item.y)),
      scale:Math.max(.4,Math.min(2.5,item.scale))
    }
    if (ornaments.includes(item.kind)) {
      decorations.push({kind:item.kind,...position})
      continue
    }
    const mediaIndex = files.length
    if (!['photo','video'].includes(item.kind) || item.mediaIndex !== mediaIndex || mediaIndex >= 12) throw invalid()
    const file = form.get('media' + mediaIndex)
    const photo = item.kind === 'photo'
    if (!(file instanceof File) || !file.size || file.size > (photo ? 5 : 20) * MB ||
        !mimeTypes.slice(photo ? 0 : 3, photo ? 3 : 5).includes(file.type)) {
      throw invalid('照片或视频的格式或大小超出限制。')
    }
    total += file.size
    if (total > maxTotal) throw invalid('照片和视频的总大小不能超过 40 MB。')
    const bytes = Buffer.from(await file.arrayBuffer())
    if (!verifiedMime(file.type, bytes)) throw invalid('文件内容与照片或视频格式不匹配。')
    files.push({type:file.type,bytes})
    decorations.push({kind:item.kind,...position,mediaIndex,mediaSize:file.size})
  }
  if (!files.length || [...form.keys()].length !== files.length + 1) throw invalid()
  const greeting = {}
  for (const [key,max] of Object.entries({recipient:80,sender:80,message:2000})) {
    const value = data.greeting?.[key]
    greeting[key] = typeof value === 'string' ? value.slice(0,max) : ''
  }
  const manifest = JSON.stringify({color:data.color,decorations,greeting,media:files.map(file => file.type)})
  return {manifest,files,size:total + Buffer.byteLength(manifest)}
}

async function createGift(req,res) {
  const contentType = req.headers['content-type'] || ''
  const length = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(length) || length < 1 || length > maxRequest) {
    return json(res,413,{error:'上传内容超出限制，照片和视频合计最多 40 MB。'})
  }
  if (!contentType.startsWith('multipart/form-data;')) throw invalid()
  const now = Date.now()
  const client = req.headers['cf-connecting-ip'] || req.socket.remoteAddress
  for (const [key, attempt] of writeAttempts) if (attempt.until <= now) writeAttempts.delete(key)
  const attempt = writeAttempts.get(client) || {count:0,until:now + 60000}
  if (attempt.count >= 6 || inFlight >= 3) return json(res,429,{error:'上传请求较多，请稍后重试。'})
  attempt.count++
  writeAttempts.set(client,attempt)
  inFlight++
  let pending
  let reserved = 0
  try {
    const request = new Request('http://localhost/api/gifts',{
      method:'POST',headers:{'Content-Type':contentType},body:Readable.toWeb(req),duplex:'half'
    })
    const form = await request.formData().catch(() => { throw invalid('文件上传中断，请重试。') })
    const gift = await parseGift(form)
    if (used + gift.size > quota) return json(res,507,{error:'礼物存储空间已满，请联系网站管理员。'})
    used += gift.size
    reserved = gift.size
    const id = randomBytes(16).toString('hex')
    pending = join(storage,'.pending-' + id)
    await mkdir(pending)
    for (const [index,file] of gift.files.entries()) await writeFile(join(pending,String(index)),file.bytes)
    await writeFile(join(pending,'gift.json'),gift.manifest)
    await rename(pending,join(storage,id))
    pending = undefined
    reserved = 0
    json(res,201,{id})
  } finally {
    inFlight--
    used -= reserved
    if (pending) await rm(pending,{recursive:true,force:true}).catch(console.error)
  }
}

function sendMedia(req,res,path,type,size) {
  const headers = {
    'Content-Type':type,'Accept-Ranges':'bytes','Cache-Control':'private, max-age=3600',
    'Content-Security-Policy':"default-src 'none'; sandbox"
  }
  let start = 0
  let end = size - 1
  if (req.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
    if (range?.[1]) {
      start = Number(range[1])
      if (range[2]) end = Math.min(end,Number(range[2]))
    } else if (range?.[2]) {
      start = Math.max(0,size - Number(range[2]))
    } else {
      start = size
    }
    if (start > end || start >= size) {
      res.writeHead(416,{'Content-Range':'bytes */' + size})
      return res.end()
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
  }
  headers['Content-Length'] = end - start + 1
  res.writeHead(req.headers.range ? 206 : 200, headers)
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(path,{start,end})
  stream.on('error',() => res.destroy())
  res.on('close',() => stream.destroy())
  stream.pipe(res)
}

const server = createServer(async (req,res) => {
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  try {
    const path = req.url.split('?')[0]
    if (path === '/api/gifts' && req.method === 'POST') return await createGift(req,res)
    if (!['GET','HEAD'].includes(req.method)) return json(res,405,{error:'此路径不支持该请求方式。'})
    if (path === '/' || path === '/index.html') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'})
      return res.end(req.method === 'HEAD' ? undefined : page)
    }
    const match = /^\/api\/gifts\/([a-f0-9]{32})(?:\/media\/(\d{1,2}))?$/.exec(path)
    if (!match) return json(res,404,{error:'找不到这个页面。'})
    const folder = join(storage,match[1])
    const gift = JSON.parse(await readFile(join(folder,'gift.json'),'utf8'))
    if (match[2] === undefined) return json(res,200,gift)
    const index = Number(match[2])
    const type = gift.media[index]
    if (!mimeTypes.includes(type)) return json(res,404,{error:'找不到这个挂饰。'})
    const media = gift.decorations.find(item => item.mediaIndex === index)
    sendMedia(req,res,join(folder,String(index)),type,media.mediaSize)
  } catch (error) {
    if (res.headersSent) return res.destroy()
    if (error.status) return json(res,error.status,{error:error.message})
    if (error.code === 'ENOENT') return json(res,404,{error:'找不到这份礼物。'})
    console.error(error)
    json(res,500,{error:'礼物服务暂时不可用，请稍后重试。'})
  }
})
server.listen(Number(process.env.PORT || 3000),'0.0.0.0')
