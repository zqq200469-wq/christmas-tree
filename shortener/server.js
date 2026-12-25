const http = require('node:http')
const mediaGifts = process.env.GIFT_DATABASE_URL ? require('./media-gifts.cjs') : null

const allowedOrigin = 'https://christmas-tree-72oz.onrender.com'
function respond(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  })
  response.end(JSON.stringify(body))
}
http.createServer((request, response) => {
  if (mediaGifts && /^\/api\/gifts(?:\/|\?|$)/.test(request.url)) return mediaGifts(request,response)
  if (request.method === 'OPTIONS') return respond(response, 200, {})
  if (request.method === 'GET' && request.url === '/health') return respond(response, 200, {ok:true})
  const match = request.method === 'GET' && /^\/g\/([A-Za-z0-9]{1,30})$/.exec(request.url)
  if (match) {
    ;(async () => {
      try {
        const upstream = await fetch('https://tinyurl.com/' + match[1], {redirect:'manual', signal:AbortSignal.timeout(12000)})
        const location = upstream.headers.get('location')
        const target = new URL(location)
        if (upstream.status < 300 || upstream.status >= 400 || target.origin !== allowedOrigin || target.pathname !== '/' || target.search || !/^#gift=[A-Za-z0-9_-]+$/.test(target.hash)) throw new Error('Invalid destination')
        response.writeHead(302, {'Location':target.href, 'Cache-Control':'public, max-age=300'})
        response.end()
      } catch (error) {
        response.writeHead(502, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'})
        response.end('<!doctype html><meta name="viewport" content="width=device-width"><p>礼物暂时无法打开，请稍后刷新重试，或请赠送者重新生成链接。</p>')
      }
    })()
    return
  }
  if (request.method !== 'POST' || request.url !== '/shorten') return respond(response, 404, {error:'Not found'})
  let body = ''
  request.on('data', chunk => {
    body += chunk
    if (body.length > 25000) request.destroy()
  })
  request.on('end', async () => {
    try {
      const data = JSON.parse(body)
      const url = new URL(data.url)
      if (url.origin !== allowedOrigin || !/^#gift=[A-Za-z0-9_-]+$/.test(url.hash) || data.url.length > 12000) {
        return respond(response, 400, {error:'Invalid gift link'})
      }
      const endpoint = new URL('https://tinyurl.com/api-create.php')
      endpoint.searchParams.set('url', data.url)
      const result = await fetch(endpoint, {signal:AbortSignal.timeout(12000)})
      const short = (await result.text()).trim()
      if (!result.ok || !/^https:\/\/tinyurl\.com\/[A-Za-z0-9]+$/.test(short)) throw new Error('Shortening failed')
      respond(response, 200, {url:'https://tree-gift-shortener.onrender.com/g/' + short.split('/').pop()})
    } catch (error) {
      respond(response, 502, {error:'Unable to create short link'})
    }
  })
}).listen(process.env.PORT || 3000, '0.0.0.0')