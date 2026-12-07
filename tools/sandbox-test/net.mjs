import net from 'node:net'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import { appendFileSync } from 'node:fs'
const log = (k, v) => { try { appendFileSync(process.env.GUARD_LOG.replace('spawn.log','net.log'), JSON.stringify({ k, v }) + '\n') } catch {} }
const ol = dns.lookup
dns.lookup = function (h, ...a) { log('dns', String(h)); return ol.call(this, h, ...a) }
const oc = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...a) { const o = a[0]; log('connect', typeof o === 'object' && o ? `${o.host}:${o.port ?? o.path}` : String(o)); return oc.apply(this, a) }
syncBuiltinESMExports()
