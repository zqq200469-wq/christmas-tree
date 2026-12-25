exports.upgradePage = function upgradePage(source) {
  function replace(before, after) {
    if (!source.includes(before)) throw new Error('Missing page marker: ' + before.slice(0, 80))
    source = source.replace(before, () => after)
  }
  replace('</style>', `
  .video-decor { border:2px solid #f4d89a; border-radius:.65rem; background:#10201b; box-shadow:0 0 14px #f4d89a50; }
  .video-decor img { width:100%; height:100%; object-fit:cover; pointer-events:none; }
  .video-decor .open-media { left:0; right:auto; top:auto; bottom:0; background:#10201be8; color:#ffe7af; }
  #media-view { width:min(90vw,46rem); padding:1rem; border:1px solid #f4d89a; border-radius:1rem; background:#10201b; color:#ffe7af; }
  #media-view::backdrop { background:#050f0de0; }
  #media-view form { display:flex; justify-content:flex-end; margin-bottom:.5rem; }
  #media-content > * { display:block; max-width:100%; max-height:72vh; margin:auto; }
  .media-hint { font-size:.83rem; }
</style>`)
  replace('<button type="button" class="quiet" id="add-video">', '<button type="button" class="quiet" id="add-photo">＋ 添加照片</button><input type="file" id="photo-file" accept="image/jpeg,image/png,image/webp" multiple hidden><button type="button" class="quiet" id="add-video">')
  replace('accept="video/*" hidden', 'accept="video/mp4,video/webm" multiple hidden')
  replace('<div id="share-result" hidden>', '<p class="media-hint">照片支持 JPG、PNG、WebP（每张 5 MB），视频支持 MP4、WebM（每段 20 MB）。一份礼物最多挂 12 个照片或视频，共 40 MB。生成含媒体的链接时会上传文件，持有链接的人都能查看。</p><div id="share-result" hidden>')
  replace('<dialog id="card"', '<dialog id="media-view" aria-label="装饰预览"><form method="dialog"><button class="quiet">关闭预览</button></form><div id="media-content"></div></dialog><dialog id="card"')
  replace('  const fileInput = document.querySelector(\'#video-file\')', `
  const mediaView = document.querySelector('#media-view')
  const mediaContent = document.querySelector('#media-content')
  mediaView.addEventListener('close', () => mediaContent.replaceChildren())
  const mediaTypes = {photo:['image/jpeg','image/png','image/webp'],video:['video/mp4','video/webm']}
  const megabyte = 1024 * 1024
  const incomingGift = location.hash.match(/^#(?:media-gift=([a-f0-9]{32})|m=([A-Za-z0-9_-]{12}))$/)?.slice(1).find(Boolean)
  const isMedia = item => Boolean(item.blob || item.mediaUrl)
  function applyGreeting(greeting = {}) {
    greetingForm.elements.recipient.value = String(greeting.recipient || '').slice(0,80)
    greetingForm.elements.sender.value = String(greeting.sender || '').slice(0,80)
    greetingForm.elements.message.value = String(greeting.message || '').slice(0,2000)
  }`)
  replace("item.blob ? 'video-decor'", "isMedia(item) ? 'video-decor'")
  const start = source.indexOf('    let video\n    if (item.blob)')
  const end = source.indexOf("    } else {\n      ornament.innerHTML", start)
  if (start < 0 || end < 0) throw new Error('Media rendering marker missing')
  replace(source.slice(start,end), `
    const objectUrl = item.blob ? URL.createObjectURL(item.blob) : null
    const mediaUrl = objectUrl || item.mediaUrl
    if (mediaUrl) {
      const photo = item.kind === 'photo'
      const preview = document.createElement(photo ? 'img' : 'video')
      preview.src = mediaUrl
      if (photo) {
        preview.alt = '照片挂饰'
      } else {
        preview.muted = true
        preview.loop = true
        preview.playsInline = true
        preview.autoplay = !reducedMotion.matches
        preview.preload = 'metadata'
      }
      const open = document.createElement('button')
      open.type = 'button'
      open.className = 'open-media'
      open.textContent = photo ? '⤢' : '▶'
      open.setAttribute('aria-label', photo ? '放大照片' : '播放视频')
      open.addEventListener('pointerdown', event => event.stopPropagation())
      open.addEventListener('click', () => {
        const full = document.createElement(photo ? 'img' : 'video')
        full.src = mediaUrl
        if (photo) full.alt = '照片挂饰'
        else {
          full.controls = true
          full.playsInline = true
          full.autoplay = true
        }
        mediaContent.replaceChildren(full)
        mediaView.showModal()
      })
      ornament.append(preview, open)
`)
  replace("'移除视频装饰'", "'移除装饰'")
  replace('if (video) URL.revokeObjectURL(video.src)', 'if (objectUrl) URL.revokeObjectURL(objectUrl)')
  const inputStart = source.indexOf("  document.querySelector('#add-video').addEventListener")
  const inputEnd = source.indexOf("  try {\n    const request = indexedDB", inputStart)
  if (inputStart < 0 || inputEnd < 0) throw new Error('File picker marker missing')
  replace(source.slice(inputStart,inputEnd), `
  for (const kind of ['photo','video']) {
    const input = document.querySelector('#' + kind + '-file')
    const label = kind === 'photo' ? '照片' : '视频'
    const limit = kind === 'photo' ? 5 : 20
    document.querySelector('#add-' + kind).addEventListener('click', () => input.click())
    input.addEventListener('change', () => {
      let added = 0
      const failures = new Set()
      for (const file of input.files) {
        if (!mediaTypes[kind].includes(file.type) || !file.size || file.size > limit * megabyte) {
          failures.add('请检查' + label + '格式和大小。')
          continue
        }
        const media = decorations.filter(isMedia)
        const size = media.reduce((total, item) => total + (item.blob?.size || item.mediaSize || 0), 0)
        if (media.length >= 12 || decorations.length >= 150 || size + file.size > 40 * megabyte) {
          failures.add('装饰已达到数量或容量上限。')
          break
        }
        const slot = media.length
        const row = Math.floor(slot / 3)
        const item = {kind, blob:file, x:.5 + (slot % 3 - 1) * (.09 + row * .035), y:.43 + row * .11}
        decorations.push(item)
        showDecoration(item)
        added++
      }
      input.value = ''
      status.textContent = (added ? '已添加 ' + added + ' 个' + label + '挂饰。' : '') + [...failures].join('')
    })
  }
`)
  replace("if (sharedTree || !read.result) return", "if (incomingGift || sharedTree || !read.result || decorations.length) return")
  replace("  document.querySelector('#share-tree').addEventListener('click', async () => {", `
  const shareButton = document.querySelector('#share-tree')
  const shareResult = document.querySelector('#share-result')
  const shareField = document.querySelector('#share-link')
  if (incomingGift) {
    shareButton.disabled = true
    stage.inert = true
    document.querySelector('[data-color]').closest('section').inert = true
    status.textContent = '正在打开送礼链接…'
    fetch('/api/gifts/' + incomingGift).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      setColor(data.color)
      applyGreeting(data.greeting)
      decorations = data.decorations.map(item => item.mediaIndex === undefined ? item : {
        ...item, mediaUrl:'/api/gifts/' + incomingGift + '/media/' + item.mediaIndex
      })
      decorations.forEach(item => showDecoration(item, true))
      status.textContent = '你收到了一棵专门装扮的圣诞树。点挂饰角上的按钮就能放大照片或播放视频。'
    }).catch(() => {
      status.textContent = '这份礼物暂时无法打开，请刷新重试或请发送人重新生成链接。'
    }).finally(() => {
      shareButton.disabled = false
      stage.inert = false
      document.querySelector('[data-color]').closest('section').inert = false
    })
  }
  shareButton.addEventListener('click', async () => {`)
  replace(`    if (decorations.some(item => item.blob)) {
      status.textContent = '视频装饰保存在本机，暂时无法通过链接发送。请移除视频后生成链接。'
      return
    }
`, '')
  replace("    const bytes = new TextEncoder().encode(JSON.stringify(data))", `
    shareResult.hidden = true
    const media = decorations.filter(isMedia)
    if (media.length) {
      const snapshot = decorations.slice()
      shareButton.disabled = true
      status.textContent = '正在上传礼物中的照片和视频，请保持页面打开…'
      try {
        const form = new FormData()
        let mediaIndex = 0
        for (let index = 0; index < snapshot.length; index++) {
          const item = snapshot[index]
          if (!isMedia(item)) continue
          const file = item.blob || await fetch(item.mediaUrl).then(response => {
            if (!response.ok) throw new Error()
            return response.blob()
          })
          Object.assign(data.decorations[index], {
            kind:item.kind || (file.type.startsWith('image/') ? 'photo' : 'video'), mediaIndex
          })
          form.set('media' + mediaIndex, file)
          mediaIndex++
        }
        form.set('gift', JSON.stringify(data))
        const response = await fetch('/api/gifts', {method:'POST', body:form})
        const result = await response.json()
        if (!response.ok) {
          status.textContent = result.error || '上传失败，请重试。'
          return
        }
        const shortId = /^[A-Za-z0-9_-]{12}$/.test(result.id)
        if (!shortId && !/^[a-f0-9]{32}$/.test(result.id)) throw new Error()
        shareField.value = location.origin + location.pathname + (shortId ? '#m=' : '#media-gift=') + result.id
        shareResult.hidden = false
        status.textContent = '送礼链接已生成，复制后发给对方。'
      } catch {
        status.textContent = '媒体上传失败，请检查网络后重试。'
      } finally {
        shareButton.disabled = false
      }
      return
    }
    const bytes = new TextEncoder().encode(JSON.stringify(data))`)
  replace('请减少视频大小后重试。', '请减少照片或视频的大小后重试。')
  return source
}