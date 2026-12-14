'use strict'
const { contextBridge, ipcRenderer } = require('electron')
const invoke = (name, value) => ipcRenderer.invoke(`pulsedesk:${name}`, value).then(result => { if (!result.ok) throw new Error(result.error); return result.value })
contextBridge.exposeInMainWorld('pulse', Object.freeze({
  overview: () => invoke('overview'), add: value => invoke('add', value), update: (id, input) => invoke('update', { id, input }), run: id => invoke('run', id),
  pause: id => invoke('pause', id), resume: id => invoke('resume', id), bulk: (ids, operation) => invoke('bulk', { ids, operation }),
  acknowledge: id => invoke('ack', id), note: (id, text) => invoke('note', { id, text }),
  addMaintenance: value => invoke('maintenance-add', value), removeMaintenance: id => invoke('maintenance-remove', id),
  scenario: name => invoke('scenario', name), profile: name => invoke('profile', name),
  saveSettings: value => invoke('settings', value), saveUi: value => invoke('ui', value), report: days => invoke('report', days),
  backup: () => invoke('backup'), openData: () => invoke('open-data'),
  exportMonitors: () => invoke('export-monitors'), importPreview: () => invoke('import-preview'), importApply: () => invoke('import-apply'), importCancel: () => invoke('import-cancel'),
  exportCsv: kind => invoke('export-csv', kind), exportReport: () => invoke('export-report'),
}))
