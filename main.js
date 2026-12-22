const path = require('path')
const fs = require('fs/promises')
const { isUtf8 } = require('buffer')
const { spawn } = require('child_process')
const teddy = require('teddy')
const { app, BrowserWindow, clipboard, dialog, ipcMain: ipc, Menu, nativeTheme, shell } = require('electron')
const windowStateKeeper = require('electron-window-state')
const isDev = !app.isPackaged

// tests run the app with their own settings directory
const isTest = !!process.env.TXT_NOTES_USER_DATA

// `npm run start-fresh` runs from source with throwaway settings, to see the app as a new user would
const isFresh = isDev && process.argv.includes('--fresh')

// keep development and test runs away from the installed app's settings
if (isTest) {
  app.setPath('userData', process.env.TXT_NOTES_USER_DATA)
} else if (isFresh) {
  app.setPath('userData', path.join(app.getPath('temp'), `txt-notes-fresh-${process.pid}`))
} else if (isDev) {
  app.setPath('userData', app.getPath('userData') + '-dev')
}

// only one copy runs per settings directory, so two windows can't overwrite each other's saves
if (!app.requestSingleInstanceLock()) {
  process.exit(0)
}

// a second launch brings the existing window forward instead
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.focus()
  }
})

// window title, marked when running from source so it can't be mistaken for the installed app
const appTitle = isDev ? `${app.getName()} (dev)` : app.getName()

// app settings, saved as json in the user data directory
const settingsFile = path.join(app.getPath('userData'), 'config.json')
let settings = {}

// resolves once every setting saved so far is on disk
let settingsSaved = Promise.resolve()

/**
 * Check whether a file or folder exists
 * @param {string} file - Path to check
 * @returns {Promise<boolean>} - Whether it exists
 */
function pathExists (file) {
  return fs.access(file).then(() => true, () => false)
}

/**
 * Lowercase a file name's extension
 * @param {string} fileName - Name of the file
 * @returns {string} - File name with a lowercase extension
 */
function lowerExtension (fileName) {
  const { name, ext } = path.parse(fileName)
  return name + ext.toLowerCase()
}

/**
 * Save a setting to the settings file
 * @param {string} key - Setting name
 * @param {*} value - Setting value
 */
function saveSetting (key, value) {
  settings[key] = value

  // one write at a time, so overlapping saves can't corrupt the file
  settingsSaved = settingsSaved.then(async () => {
    await fs.mkdir(path.dirname(settingsFile), { recursive: true })
    await fs.writeFile(settingsFile, JSON.stringify(settings, null, '\t'))
  }).catch(console.error)
}

// light or dark mode, following the system unless the user picked one; the page follows along through prefers-color-scheme
const appearances = ['system', 'light', 'dark']

/**
 * Load saved settings and apply the ones needed before the window opens
 */
async function loadSettings () {
  try {
    settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
  } catch {} // no settings saved yet

  nativeTheme.themeSource = appearances.includes(settings.appearance) ? settings.appearance : 'system'
}

/**
 * Change and remember the app's appearance
 * @param {string} appearance - One of system, light, or dark
 */
function setAppearance (appearance) {
  if (appearances.includes(appearance)) {
    nativeTheme.themeSource = appearance
    saveSetting('appearance', appearance)
  }
}

/**
 * Window background matching the page, so there's no flash before it's drawn
 * @returns {string} - Background color for the current appearance
 */
function windowBackground () {
  return nativeTheme.shouldUseDarkColors ? '#363636' : '#f3f3f3'
}

// template files by the name they're rendered under
const templateFiles = {
  dirPickerTemplate: 'firstLoad.html',
  mainTemplate: 'noteViewer.html',
  noteListTemplate: 'noteList.html'
}

// template contents, read the first time each is rendered
const templates = {}

// tell Teddy where templates are
teddy.setTemplateRoot(path.join(__dirname, 'templates'))

// in-memory cache of note contents, keyed by base directory then file name
const notesCache = new Map()

// global references to info about last element right clicked
let elementIsFile
let elementIsFileList
let elementIsPinned

// auto reload the page or app in dev mode when files change
if (isDev && !isTest) {
  watchForChanges('.')
  watchForChanges('templates')
}

// waits to act on a change, since a single save can report several
let changeTimer

/**
 * Reload or restart the app when a file in a folder changes
 * @param {string} folder - Folder to watch, relative to the app
 */
async function watchForChanges (folder) {
  for await (const { filename } of fs.watch(path.join(__dirname, folder))) {
    const restart = ['main.js', 'menu.js', 'preload.js'].includes(filename) || (folder === 'templates' && filename?.endsWith('.html'))

    if (restart || ['renderer.js', 'renderer.css'].includes(filename)) {
      clearTimeout(changeTimer)
      changeTimer = setTimeout(() => restart ? restartApp() : mainWindow?.webContents.reloadIgnoringCache(), 100)
    }
  }
}

// start a new copy of the app and close this one, without app.relaunch since it discards the new copy's console output
function restartApp () {
  app.releaseSingleInstanceLock()
  spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'inherit' }).unref()
  app.exit()
}

// handle app exit
ipc.handle('exit', async () => {
  await settingsSaved
  app.exit()
})

/**
 * IPC handlers
 */

// handle getting settings values
ipc.handle('storeGet', async (event, key) => {
  // in dev mode notes default to the tmp directory, unless starting fresh
  if (isDev && !isFresh && key === 'baseDir' && !settings.baseDir) {
    await fs.mkdir('./tmp', { recursive: true })
    return './tmp'
  }

  return settings[key]
})

// handle getting the platform name
ipc.handle('platform', (event) => {
  return process.platform
})

// open native print dialog for currently viewed note
ipc.handle('printNote', () => {
  mainWindow.webContents.print({
    color: false
  })
})

// gather up each note in the base directory
ipc.handle('gatherNotes', async (event, baseDir) => {
  // only one directory is in use at a time, so drop caches for any other
  if (!notesCache.has(baseDir)) {
    notesCache.clear()
  }

  const cachedMap = notesCache.get(baseDir) || new Map()
  const txtFileNames = (await fs.readdir(baseDir)).filter(fileName => /\.(txt|md)$/i.test(path.extname(fileName)))

  // read all txt and md files in chosen directory in parallel
  const results = await Promise.all(txtFileNames.map(async fileName => {
    try {
      const filePath = path.join(baseDir, fileName)
      const stats = await fs.stat(filePath)

      // skip anything that isn't a regular file (e.g. a folder named .txt)
      if (!stats.isFile()) {
        return null
      }

      const { mtimeMs } = stats
      const cachedNote = cachedMap.get(fileName)

      // reuse cached content when the file hasn't changed since it was last read
      if (cachedNote && cachedNote.dateCode === mtimeMs) {
        return cachedNote
      }

      return {
        fileName,
        name: path.parse(fileName).name, // file name without extension
        dateCode: mtimeMs,
        content: await readNote(filePath)
      }
    } catch {
      // skip files that can't be read
      // TODO: consider implementing warnings for these
      return null
    }
  }))

  const newNotes = results.filter(Boolean)
  notesCache.set(baseDir, new Map(newNotes.map(note => [note.fileName, note])))
  return newNotes
})

// create a new blank note file
ipc.handle('addNote', async (event, baseDir, newFileName) => {
  // appending nothing creates the file without touching an existing one
  await fs.appendFile(path.join(baseDir, newFileName), '')
})

// update note contents and return the new modified time or null if it wasn't saved
ipc.handle('updateNote', async (event, baseDir, fileName, content, original, displayName) => {
  const filePath = path.join(baseDir, fileName)

  try {
    let existing
    try {
      existing = decodeNote(await fs.readFile(filePath))
    } catch (err) {
      // a missing file is created
      if (err.code !== 'ENOENT') {
        throw err
      }
    }

    // ask before replacing changes the editor never showed
    if (existing && ![original, content].includes(existing.content)) {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Overwrite', 'Cancel'],
        message: `${displayName} was changed outside of the app.`,
        detail: 'Saving will overwrite those changes.',
        defaultId: 1
      })

      // 0 means overwrite
      if (result.response !== 0) {
        return null
      }
    }

    await fs.writeFile(filePath, encodeNote(content, existing?.encoding, existing?.lineEnding))
    return (await fs.stat(filePath)).mtimeMs
  } catch (err) {
    await dialog.showMessageBox(mainWindow, { type: 'error', message: `Unable to save ${displayName}.`, detail: err.message })
    return null
  }
})

// update window title to include file name
ipc.handle('updateTitle', async (event, name) => {
  // reset to just the app name when no note is open
  mainWindow.setTitle(name ? `${name} — ${appTitle}` : appTitle)
})

// return an information object for a note by path
ipc.handle('getNoteInfo', async (event, baseDir, fileName) => {
  const file = path.join(baseDir, fileName)
  const stats = await fs.stat(file)
  const noteData = {
    fileName,
    name: path.parse(fileName).name, // file name without extension
    dateCode: stats.mtimeMs,
    content: await readNote(file)
  }

  return noteData
})

// copy a dropped file into the notes directory and return its new name, or null if it can't be a note
ipc.handle('importNote', async (event, baseDir, filePath) => {
  // only regular files can become notes, not folders named like txt files
  if (!(await fs.stat(filePath)).isFile()) {
    return null
  }

  const { dir, base, name, ext } = path.parse(filePath)

  // a file dropped from the notes directory is already there
  if (path.resolve(dir) === path.resolve(baseDir)) {
    return base
  }

  // number the copy if a note with that name already exists in any case
  const taken = new Set((await fs.readdir(baseDir)).map(file => file.toLowerCase()))
  let fileName = lowerExtension(base)
  for (let i = 2; taken.has(fileName.toLowerCase()) || await pathExists(path.join(baseDir, fileName)); i++) {
    fileName = lowerExtension(`${name} (${i})${ext}`)
  }

  await fs.copyFile(filePath, path.join(baseDir, fileName))
  return fileName
})

// reveal a note in the system file browser
ipc.handle('showInFolder', (event, baseDir, fileName) => {
  shell.showItemInFolder(path.resolve(baseDir, fileName))
})

// save a copy of a note under a name and location the user picks
ipc.handle('exportNote', async (event, baseDir, fileName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(app.getPath('documents'), lowerExtension(fileName)),
    filters: [
      { name: 'Text', extensions: ['txt'] },
      { name: 'Markdown', extensions: ['md'] }
    ].sort(filter => filter.extensions.includes(path.extname(fileName).slice(1).toLowerCase()) ? -1 : 0) // the note's own format first
  })

  if (!result.canceled && result.filePath) {
    await fs.copyFile(path.join(baseDir, fileName), result.filePath)
  }
})

// handle writing data to the system clipboard
ipc.handle('writeClipboard', (event, data) => {
  clipboard.writeText(data)
})

// handle updating settings
ipc.on('storeSet', (event, key, value) => saveSetting(key, value))

// handle close confirmation dialog
ipc.handle('confirmClose', async (event, fileName) => {
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: 'Confirm',
    buttons: ['Save', "Don't Save", 'Cancel'],
    message: `Would you like to save ${fileName} before closing?`,
    defaultId: 0
  })

  return result
})

// handle navigate away confirmation dialog
ipc.handle('confirmNavigateAway', async (event, fileName) => {
  const result = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Save', "Don't Save", 'Cancel'],
    message: `Would you like to save ${fileName}?`,
    defaultId: 0
  })

  return result
})

// handle file deletion confirmation dialog
ipc.handle('removeHandler', async (event, baseDir, fileName, displayName) => {
  const result = await dialog.showMessageBox({
    type: 'question',
    buttons: ['No', 'Yes'],
    message: `Are you sure you want to delete ${displayName}?`
  })

  // 1 means yes
  if (result.response === 1) {
    const file = path.join(baseDir, fileName)
    await fs.unlink(file)
    return true
  }

  return false
})

// rename a note and set last modified time, or return false if another file has the name
ipc.handle('renameHandler', async (event, baseDir, oldFileName, newFileName, nowTime) => {
  const date = new Date(nowTime)
  const oldPath = path.join(baseDir, oldFileName)
  const newPath = path.join(baseDir, newFileName)

  // renaming replaces any file in the way, though a case change can find the note itself
  const [note, existing] = await Promise.all([oldPath, newPath].map(file => fs.lstat(file, { bigint: true }).catch(() => null)))
  if (existing && existing.ino !== note?.ino) {
    return false
  }

  // rename the file itself
  await fs.rename(oldPath, newPath)

  // update file modified time
  await fs.utimes(newPath, date, date)
  return true
})

// handle directory picker dialog
ipc.handle('directoryPicker', async (event, fileName) => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  })

  return result
})

// pop up the saved notes folders under the folder button
ipc.handle('folderMenu', async (event, folders, current, x, y) => {
  const send = (...params) => () => mainWindow.webContents.send('ping', ...params)
  const available = await Promise.all(folders.map(pathExists))
  const names = folders.map(folder => path.basename(path.resolve(folder)))

  // folders that share a name also show where they are
  const label = folder => {
    const name = names[folders.indexOf(folder)]
    return names.filter(other => other === name).length > 1 ? `${name} — ${path.dirname(path.resolve(folder))}` : name
  }

  const others = folders.filter(folder => folder !== current)

  Menu.buildFromTemplate([
    ...folders.map((folder, i) => ({
      label: label(folder),
      type: 'checkbox',
      checked: folder === current,
      enabled: available[i],
      click: send('switchFolder', folder)
    })),
    { type: 'separator' },
    { label: 'Add Folder…', click: send('addFolder') },
    {
      label: 'Remove from List',
      visible: others.length > 0,
      submenu: others.map(folder => ({ label: label(folder), click: send('removeFolder', folder) }))
    }
  ]).popup({ window: mainWindow, x, y })
})

// pop up the note sort orders under the sort button
ipc.handle('sortMenu', (event, current, x, y) => {
  const item = (label, order) => ({
    label,
    type: 'radio',
    checked: order === current,
    click: () => mainWindow.webContents.send('ping', 'sortNotes', order)
  })

  Menu.buildFromTemplate([
    item('Date Modified, Newest First', 'modifiedDesc'),
    item('Date Modified, Oldest First', 'modifiedAsc'),
    { type: 'separator' },
    item('Name, A to Z', 'nameAsc'),
    item('Name, Z to A', 'nameDesc')
  ]).popup({ window: mainWindow, x, y })
})

// render templates on demand
ipc.handle('renderTemplate', async (event, templateName, model) => {
  templates[templateName] ??= await fs.readFile(path.join(__dirname, 'templates', templateFiles[templateName]), 'utf8')
  return teddy.render(templates[templateName], model)
})

// byte order marks that identify a text file's encoding
const BOMS = {
  utf8bom: Buffer.from([0xEF, 0xBB, 0xBF]),
  utf16le: Buffer.from([0xFF, 0xFE]),
  utf16be: Buffer.from([0xFE, 0xFF])
}

// text decoder labels by encoding
const decoders = {
  utf8: 'utf-8',
  utf8bom: 'utf-8',
  utf16le: 'utf-16le',
  utf16be: 'utf-16be',
  windows1252: 'windows-1252'
}

// every windows-1252 character, positioned by its byte value
const windows1252 = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i))

/**
 * Work out a note's encoding from its byte order mark, or whether it's valid utf8 without one
 * @param {Buffer} buffer - File contents
 * @returns {string} - One of utf8, utf8bom, utf16le, utf16be, windows1252
 */
function detectEncoding (buffer) {
  for (const [encoding, bom] of Object.entries(BOMS)) {
    if (buffer.subarray(0, bom.length).equals(bom)) {
      return encoding
    }
  }

  // windows-1252 gives every byte a character, so text in any older encoding survives a save
  return isUtf8(buffer) ? 'utf8' : 'windows1252'
}

/**
 * Decode a note, stripping any byte order mark and normalizing line endings the way the editor does
 * @param {Buffer} buffer - File contents
 * @returns {object} - Note content, with the encoding and line ending to save it with
 */
function decodeNote (buffer) {
  const encoding = detectEncoding(buffer)
  const text = new TextDecoder(decoders[encoding]).decode(buffer.subarray(BOMS[encoding]?.length ?? 0))

  return {
    content: text.replace(/\r\n?/g, '\n'),
    encoding,
    lineEnding: /\r\n?|\n/.exec(text)?.[0] // the first one speaks for the file
  }
}

/**
 * Read a note as text
 * @param {string} filePath - Path to the note
 * @returns {string} - Note content
 */
async function readNote (filePath) {
  return decodeNote(await fs.readFile(filePath)).content
}

/**
 * Encode note content for writing, restoring its byte order mark and line endings
 * @param {string} content - Note content
 * @param {string} encoding - One of utf8, utf8bom, utf16le, utf16be, windows1252
 * @param {string} lineEnding - Line ending to write
 * @returns {Buffer} - Bytes to write
 */
function encodeNote (content, encoding = 'utf8', lineEnding = '\n') {
  const text = content.replaceAll('\n', lineEnding)

  if (encoding === 'utf16le') {
    return Buffer.concat([BOMS.utf16le, Buffer.from(text, 'utf16le')])
  } else if (encoding === 'utf16be') {
    return Buffer.concat([BOMS.utf16be, Buffer.from(text, 'utf16le').swap16()])
  } else if (encoding === 'utf8bom') {
    return Buffer.concat([BOMS.utf8bom, Buffer.from(text, 'utf8')])
  } else if (encoding === 'windows1252') {
    const bytes = Array.from(text, character => windows1252.indexOf(character))

    // characters windows-1252 doesn't have need utf8
    if (!bytes.includes(-1)) {
      return Buffer.from(bytes)
    }
  }

  return Buffer.from(text, 'utf8')
}

/**
 * Open a link in the system default app when it uses a safe protocol
 * @param {string} url - Link to open
 */
function openExternalLink (url) {
  try {
    if (['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) {
      shell.openExternal(url)
    }
  } catch {}
}

/**
 * Let the user know when a newer release is available on GitHub
 * @param {boolean} quiet - Only speak up when there's an update
 */
async function checkForUpdates (quiet) {
  const current = app.getVersion()
  let release

  try {
    const response = await fetch('https://api.github.com/repos/Autre31415/txt-notes/releases/latest')
    release = await response.json()
    release.version = release.tag_name.replace(/^v/, '')
  } catch {
    if (!quiet) {
      dialog.showMessageBox({ type: 'error', message: 'Unable to check for updates.' })
    }
    return
  }

  // numeric comparison so 0.10.0 counts as newer than 0.9.0
  if (release.version.localeCompare(current, undefined, { numeric: true }) > 0) {
    const result = await dialog.showMessageBox({
      type: 'info',
      buttons: ['Download', 'Later'],
      message: `txt-notes ${release.version} is available.`,
      detail: `You have version ${current}.`,
      defaultId: 0
    })

    // 0 means download
    if (result.response === 0) {
      openExternalLink(release.html_url)
    }
  } else if (!quiet) {
    dialog.showMessageBox({ type: 'info', message: `txt-notes ${current} is the latest version.` })
  }
}

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
let mainWindow

async function createWindow () {
  // dynamic import on modules that don't support commonjs
  const { default: contextMenu } = await import('electron-context-menu')

  const mainWindowState = windowStateKeeper({
    defaultWidth: 1400,
    defaultHeight: 800
  })

  // Create the browser window.
  mainWindow = new BrowserWindow({
    x: mainWindowState.x,
    y: mainWindowState.y,
    width: mainWindowState.width,
    height: mainWindowState.height,
    minWidth: 500,
    minHeight: 500,
    webPreferences: {
      preload: path.resolve(app.getAppPath(), 'preload.js'),
      contextIsolation: true,
      sandbox: true
    },
    titleBarStyle: 'hiddenInset',
    title: appTitle,
    backgroundColor: windowBackground(),
    show: false
  })

  // show once drawn, and prevent tests from stealing focus
  mainWindow.once('ready-to-show', () => isTest ? mainWindow.showInactive() : mainWindow.show())

  // keep the window title under the app's control rather than the page's
  mainWindow.on('page-title-updated', event => event.preventDefault())

  // and load the main entrypoint (main.html)
  mainWindow.loadFile('./templates/main.html')

  // never let links in notes navigate the app window away
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    openExternalLink(url)
  })

  // deny any attempts to open extra windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url)
    return { action: 'deny' }
  })

  // Create the menu
  require('./menu.js')(mainWindow, { checkForUpdates, setAppearance })

  // keep the window background in step with the appearance, including system changes
  nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(windowBackground()))

  // quietly check for a newer release when running a packaged build
  if (!isDev) {
    checkForUpdates(true)
  }

  mainWindowState.manage(mainWindow)

  // remember what was right clicked so the context menu can show the right items
  ipc.handle('elementIsFile', (event, isFile, isFileList, isPinned) => {
    elementIsFile = isFile
    elementIsFileList = isFileList
    elementIsPinned = isPinned
  })

  // Setup the context menu
  contextMenu({
    prepend: (defaultActions, params, browserWindow) => [
      {
        label: 'New File…',
        visible: elementIsFileList || elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'newFile')
      },
      {
        label: 'New Markdown File…',
        visible: elementIsFileList || elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'newMarkdownFile')
      },
      defaultActions.separator(),
      {
        label: elementIsPinned ? 'Unpin' : 'Pin',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'togglePin')
      },
      defaultActions.separator(),
      {
        label: { darwin: 'Show in Finder', win32: 'Show in File Explorer' }[process.platform] || 'Open Containing Folder',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'showInFolder')
      },
      {
        label: 'Export As…',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'exportNote')
      },
      {
        label: 'Copy Name',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'copyFileName')
      },
      defaultActions.separator(),
      {
        label: 'Rename…',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'renameFile')
      },
      {
        label: 'Delete',
        visible: elementIsFile,
        click: () => mainWindow.webContents.send('ping', 'deleteFile')
      }
    ]
  })

  mainWindow.on('closed', function () {
    mainWindow = null
  })

  // inform renderer of close event
  mainWindow.on('close', event => {
    // a crashed page can't answer, so let the window close
    if (mainWindow.webContents.isCrashed()) {
      return
    }

    event.preventDefault()
    mainWindow.webContents.send('ping', 'confirmClose')
  })
}

app.on('ready', async () => {
  await loadSettings()
  createWindow()
})

// Quit when all windows are closed.
app.on('window-all-closed', function () {
  app.quit()
})
