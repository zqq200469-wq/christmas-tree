const {Readable} = require('node:stream')
const {randomBytes} = require('node:crypto')

const {Pool} = require('pg')
const pool = new Pool({connectionString:process.env.GIFT_DATABASE_URL,max:5})
let schema
function ensureSchema() {
  schema ||= pool.query(`
    CREATE TABLE IF NOT EXISTS gifts (
      id text PRIMARY KEY, manifest jsonb NOT NULL, size integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gift_media (
      gift_id text NOT NULL REFERENCES gifts(id) ON DELETE CASCADE,
      idx integer NOT NULL, bytes bytea NOT NULL, PRIMARY KEY(gift_id,idx)
    );
  `).catch(error => { schema = undefined; throw error })
  return schema
}
const MB = 1024 * 1024
const maxTotal = 40 * MB
const maxRequest = maxTotal + 65536
const quota = 750 * MB
const colors = ['silver','green','pink','blue','purple','gold']
const ornaments = ['gingerbread','hat','star','gift','candy','bell','snow','sock']
const mimeTypes = ['image/jpeg','image/png','image/webp','video/mp4','video/webm']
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
  try {
    const request = new Request('http://localhost/api/gifts',{
      method:'POST',headers:{'Content-Type':contentType},body:Readable.toWeb(req),duplex:'half'
    })
    const form = await request.formData().catch(() => { throw invalid('文件上传中断，请重试。') })
    const gift = await parseGift(form)
    await ensureSchema()
    const client = await pool.connect()
    const id = randomBytes(9).toString('base64url')
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(6418401)')
      const {rows:[{used}]} = await client.query('SELECT COALESCE(SUM(size),0) AS used FROM gifts')
      if (Number(used) + gift.size > quota) {
        await client.query('ROLLBACK')
        return json(res,507,{error:'礼物存储空间已满，请联系网站管理员。'})
      }
      await client.query('INSERT INTO gifts (id,manifest,size) VALUES ($1,$2,$3)',[id,gift.manifest,gift.size])
      for (const [index,file] of gift.files.entries()) {
        await client.query('INSERT INTO gift_media (gift_id,idx,bytes) VALUES ($1,$2,$3)',[id,index,file.bytes])
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(console.error)
      throw error
    } finally {
      client.release()
    }
    json(res,201,{id})
  } finally {
    inFlight--
  }
}

async function sendMedia(req,res,id,index,type,size) {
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
  let bytes
  if (req.method !== 'HEAD') {
    const {rows:[media]} = await pool.query(
      'SELECT substring(bytes FROM $3 FOR $4) AS bytes FROM gift_media WHERE gift_id=$1 AND idx=$2',
      [id,index,start + 1,end - start + 1]
    )
    if (!media) return json(res,404,{error:'找不到这个挂饰。'})
    bytes = media.bytes
  }
  res.writeHead(req.headers.range ? 206 : 200, headers)
  res.end(bytes)
}

module.exports = async function handleMediaGifts(req,res) {
  const origin = 'https://christmas-tree-72oz.onrender.com'
  res.setHeader('Access-Control-Allow-Origin',origin)
  res.setHeader('Access-Control-Allow-Methods','GET, HEAD, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Range')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== origin) {
    return json(res,403,{error:'请通过圣诞树原站上传礼物。'})
  }
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  try {
    const path = req.url.split('?')[0]
    if (path === '/api/gifts' && req.method === 'POST') return await createGift(req,res)
    if (!['GET','HEAD'].includes(req.method)) return json(res,405,{error:'此路径不支持该请求方式。'})
    const match = /^\/api\/gifts\/((?:[a-f0-9]{32}|[A-Za-z0-9_-]{12}))(?:\/media\/(\d{1,2}))?$/.exec(path)
    if (!match) return json(res,404,{error:'找不到这个页面。'})
    await ensureSchema()
    const {rows:[record]} = await pool.query('SELECT manifest FROM gifts WHERE id=$1',[match[1]])
    if (!record) return json(res,404,{error:'找不到这份礼物。'})
    const gift = record.manifest
    if (match[2] === undefined) return json(res,200,gift)
    const index = Number(match[2])
    const type = gift.media[index]
    if (!mimeTypes.includes(type)) return json(res,404,{error:'找不到这个挂饰。'})
    const media = gift.decorations.find(item => item.mediaIndex === index)
    return await sendMedia(req,res,match[1],index,type,media.mediaSize)
  } catch (error) {
    if (res.headersSent) return res.destroy()
    if (error.status) return json(res,error.status,{error:error.message})
    if (error.code === 'ENOENT') return json(res,404,{error:'找不到这份礼物。'})
    console.error(error)
    json(res,500,{error:'礼物服务暂时不可用，请稍后重试。'})
  }
}