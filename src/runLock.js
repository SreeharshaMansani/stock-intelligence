'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function acquireRunLock(directory = path.resolve(__dirname, '../.runtime')) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'pipeline.lock');
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); }
      finally { fs.closeSync(fd); }
      return () => {
        try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); }
        catch (error) { if (error.code !== 'ENOENT') console.warn('[Run] Could not release pipeline lock'); }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch { throw new Error('A pipeline run is starting or its lock needs inspection.'); }
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid pipeline lock; inspect .runtime/pipeline.lock.');
      try { process.kill(owner.pid, 0); }
      catch (probe) {
        if (probe.code === 'ESRCH') { fs.unlinkSync(file); continue; }
      }
      throw new Error('A pipeline run is already in progress.');
    }
  }
  throw new Error('Could not acquire pipeline lock.');
}
module.exports = { acquireRunLock };
