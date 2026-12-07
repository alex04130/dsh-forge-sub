import net from 'node:net'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import { appendFileSync } from 'node:fs'
const log = (k, v) => { try { appendFileSync(process.env.GUARD_LOG.replace('spawn.log','net.log'), JSON.stringify({ k, v }) + '\n') } catch {} }
const ol = dns.lookup
dns.lookup = function (h, ...a) { log('dns', String(h)); return ol.call(this, h, ...a) }
const oc = net.Socket.prototype.connect
// net.connect 内部把参数规整成 [options, cb] 再交给 socket.connect：两种形状都认
net.Socket.prototype.connect = function (...a) {
  const o = Array.isArray(a[0]) ? a[0][0] : a[0]
  log('connect', typeof o === 'object' && o ? (o.path ? `pipe:${o.path}` : `${o.host ?? 'localhost'}:${o.port}`) : `localhost:${o}`)
  return oc.apply(this, a)
}
syncBuiltinESMExports()
