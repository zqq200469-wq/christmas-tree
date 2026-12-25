const fs = require('node:fs')
const {upgradePage} = require('./upgrade-page.cjs')
const origin = 'https://tree-gift-shortener.onrender.com'
const source = fs.readFileSync('index.html','utf8').replace(/\r\n/g,'\n')
const page = upgradePage(source).replaceAll("'/api/gifts", "'" + origin + "/api/gifts")
fs.mkdirSync('dist',{recursive:true})
fs.writeFileSync('dist/index.html',page)
