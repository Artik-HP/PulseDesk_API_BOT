'use strict'
const { contextBridge, ipcRenderer } = require('electron')
const invoke = (name, value) => ipcRenderer.invoke(`pulsedesk:${name}`, value).then(result => { if (!result.ok) throw new Error(result.error); return result.value })
contextBridge.exposeInMainWorld('pulse', Object.freeze({
  overview: () => invoke('overview'), add: value => invoke('add', value), run: id => invoke('run', id),
  pause: id => invoke('pause', id), resume: id => invoke('resume', id), acknowledge: id => invoke('ack', id),
  scenario: name => invoke('scenario', name), profile: name => invoke('profile', name),
  saveSettings: value => invoke('settings', value), report: days => invoke('report', days),
  backup: () => invoke('backup'), openData: () => invoke('open-data'),
}))
