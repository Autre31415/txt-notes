const { test, expect, _electron: electron } = require('@playwright/test')
const fs = require('fs')
const os = require('os')
const path = require('path')

let app
let page
let dir
let notesDir

/**
 * Launch the app against a fresh notes directory
 * @param {object} notes - Note contents keyed by file name, newest first
 * @param {object} [settings] - Saved app settings to start with
 */
async function launch (notes, settings) {
  // the app reads notes from ./tmp in dev mode, so run it from a temp directory
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'txt-notes-')))
  notesDir = path.join(dir, 'tmp')
  fs.mkdirSync(notesDir)

  // stagger modified times so list order is predictable, starting a day back
  // so changes made during a test show a different modified time
  let time = Date.now() / 1000 - 86400
  for (const [fileName, content] of Object.entries(notes)) {
    fs.writeFileSync(path.join(notesDir, fileName), content)
    fs.utimesSync(path.join(notesDir, fileName), time, time)
    time -= 60
  }

  if (settings) {
    fs.mkdirSync(path.join(dir, 'userData'))
    fs.writeFileSync(path.join(dir, 'userData', 'config.json'), JSON.stringify(settings))
  }

  await start()
}

/**
 * Start the app, keeping settings in the test directory
 */
async function start () {
  app = await electron.launch({
    args: [path.join(__dirname, '..')],
    colorScheme: null, // let the app's appearance setting decide rather than playwright's light default
    cwd: dir,
    env: { ...process.env, TXT_NOTES_USER_DATA: path.join(dir, 'userData') }
  })
  page = await app.firstWindow()

  // the panes get their widths once everything else is ready to use
  await page.waitForSelector('#grid[style], #dirPicker', { state: 'attached' })
}

/**
 * Locate a note in the list by name
 * @param {string} name - Note name without extension
 */
function note (name) {
  return page.locator('#fileNames').getByText(name, { exact: true })
}

/**
 * Answer native message boxes with the given button
 * @param {number} response - Index of the button to press
 */
async function answerDialogs (response) {
  await app.evaluate(({ dialog }, response) => {
    dialog.showMessageBox = async () => ({ response })
  }, response)
}

/**
 * Click an item in the app menu
 * @param {...string} labels - Labels leading to the item, e.g. 'View', 'Appearance', 'Light'
 */
async function clickMenu (...labels) {
  await app.evaluate(({ Menu }, labels) => {
    let item = { submenu: Menu.getApplicationMenu() }
    for (const label of labels) {
      item = item.submenu.items.find(item => item.label === label)
    }
    item.click()
  }, labels)
}

/**
 * Right click a note and pick a context menu action
 * @param {string} name - Note name without extension
 * @param {string} action - Message the context menu item sends
 */
async function contextMenu (name, action) {
  // the native menu can't be driven, so send its message directly
  await note(name).dispatchEvent('contextmenu')
  await app.evaluate(({ BrowserWindow }, action) => {
    BrowserWindow.getAllWindows()[0].webContents.send('ping', action)
  }, action)
}

/**
 * Click a toolbar button that pops up a native menu and wait for the menu
 * @param {string} selector - Selector of the button
 */
async function openMenu (selector) {
  // the native menu can't be driven, so keep it for its items to be clicked directly
  await app.evaluate(({ Menu }) => {
    globalThis.menu = null
    Menu.prototype.popup = function () { globalThis.menu = this }
  })
  await page.click(selector)
  await expect.poll(() => app.evaluate(() => !!globalThis.menu)).toBe(true)
}

/**
 * Read a note's contents from disk
 * @param {string} name - Note name without extension
 */
function readNote (name) {
  return fs.readFileSync(path.join(notesDir, name + '.txt'), 'utf8')
}

// start every test from a clean slate so none depends on what ran before it
test.beforeEach(() => {
  app = page = dir = notesDir = null
})

test.afterEach(async () => {
  // a skipped test never launched the app, so there's nothing to clean up
  if (app) {
    // discard any unsaved edits so closing doesn't wait on a dialog
    await answerDialogs(1)
    await app.close()
  }

  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('lists notes newest first and opens them', async () => {
  await launch({ 'newer.txt': 'one', 'older.txt': 'two' })

  await expect(page.locator('#fileNames li')).toHaveText(['newer', 'older'])

  await note('older').click()
  await expect(page.locator('#fileEditor')).toHaveValue('two')
  await expect(page.locator('nav h1')).toHaveText('older.txt')
})

test('creates notes and moves saved notes to the top', async () => {
  await launch({ 'newer.txt': 'one', 'older.txt': 'two' })

  await page.click('#addFile')
  await page.keyboard.type('fresh')
  await page.keyboard.press('Enter')
  await expect(page.locator('nav h1')).toHaveText('fresh.txt')
  expect(readNote('fresh')).toBe('')

  await note('older').click()
  const modified = await page.locator('#lastModified').textContent()
  await page.locator('#fileEditor').fill('edited')
  await expect(note('older')).toHaveClass(/edited/)
  await page.click('#saveFile')

  await expect(note('older')).not.toHaveClass(/edited/)
  await expect(page.locator('#lastModified')).not.toHaveText(modified)
  await expect(page.locator('#fileNames li')).toHaveText(['older', 'fresh', 'newer'])
  expect(readNote('older')).toBe('edited')
})

test('renames notes, allowing case changes but not duplicates', async () => {
  await launch({ 'alpha.txt': '', 'beta.txt': '' })
  const input = page.locator('.fileNameEdit')

  // escape cancels even after focus leaves the input
  await contextMenu('alpha', 'renameFile')
  await expect(input).toBeVisible()
  await page.locator('#fileEditor').focus()
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)

  // canceling or keeping the same name leaves the open note selected
  const selected = page.locator('#fileNames .highlight')
  await note('beta').click()
  await contextMenu('alpha', 'renameFile')
  await input.press('Escape')
  await expect(selected).toHaveText(['beta'])
  await contextMenu('beta', 'renameFile')
  await input.press('Enter')
  await expect(selected).toHaveText(['beta'])
  await page.locator('#fileEditor').fill('edited')
  await page.click('#saveFile')
  await expect(page.locator('#fileNames li')).toHaveText(['beta', 'alpha'])

  await contextMenu('alpha', 'renameFile')
  await input.fill('BETA')
  expect(await input.evaluate(el => el.validationMessage)).toBe('This name matches another file')

  await input.fill('Alpha')
  await page.keyboard.press('Enter')
  await expect(note('Alpha')).toBeVisible()
  expect(fs.readdirSync(notesDir)).toContain('Alpha.txt')
})

test('lists markdown notes alongside text notes', async () => {
  await launch({ 'todo.txt': 'plain', 'ideas.md': '# ideas' })
  const extension = name => note(name).evaluate(el => window.getComputedStyle(el, '::after').content)
  const input = page.locator('.fileNameEdit')

  expect(await extension('ideas')).toBe('".md"')
  expect(await extension('todo')).toBe('none')

  // a markdown note can share a name with a text note
  await contextMenu('ideas', 'renameFile')
  await input.fill('todo')
  expect(await input.evaluate(el => el.validationMessage)).toBe('')
  await page.keyboard.press('Enter')
  await expect(page.locator('li[data-file="todo.md"][data-markdown]')).toBeVisible()
  expect(fs.readdirSync(notesDir).sort()).toEqual(['todo.md', 'todo.txt'])
  await expect(page.locator('#fileEditor')).toHaveValue('# ideas')

  // new markdown notes come from the context menu, or from typing the extension
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('ping', 'newMarkdownFile'))
  await input.fill('plans')
  await input.press('Enter')
  await expect(page.locator('nav h1')).toHaveText('plans.md') // adding has to finish before another can start
  await page.click('#addFile')
  await input.fill('list.md')
  await input.press('Enter')
  await expect(page.locator('li[data-file="list.md"][data-markdown]')).toBeVisible()
  expect(fs.readdirSync(notesDir).sort()).toEqual(['list.md', 'plans.md', 'todo.md', 'todo.txt'])
})

test('treats uppercase extensions like lowercase ones', async () => {
  await launch({ 'todo.TXT': 'plain', 'list.MD': '- [ ] milk' })
  const input = page.locator('.fileNameEdit')
  const title = page.locator('nav h1')
  await expect(page.locator('#fileNames li')).toHaveText(['todo', 'list'])

  // the extension's case never shows
  await note('todo').click()
  await expect(title).toHaveText('todo.txt')
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toMatch(/^todo\.txt — /)
  await note('list').click()
  await expect(title).toHaveText('list.md')
  await expect(page.locator('#listMarks .checkbox')).toHaveCount(1)

  // saving and keeping the same name leave the file name alone
  await page.locator('#fileEditor').fill('- [x] milk')
  await page.click('#saveFile')
  await expect(note('list')).not.toHaveClass(/edited/)
  await contextMenu('list', 'renameFile')
  await input.press('Enter')
  await expect(input).toHaveCount(0)
  expect(fs.readdirSync(notesDir).sort()).toEqual(['list.MD', 'todo.TXT'])

  // new names lowercase it
  await contextMenu('list', 'renameFile')
  await input.fill('groceries')
  await input.press('Enter')
  await expect(page.locator('li[data-file="groceries.md"][data-markdown]')).toBeVisible()
  expect(fs.readdirSync(notesDir).sort()).toEqual(['groceries.md', 'todo.TXT'])
  await expect(page.locator('#fileEditor')).toHaveValue('- [x] milk')
})

test('tells apart notes that only differ by the case of their extension', async () => {
  await launch({ 'todo.txt': 'lower' })
  test.skip(fs.existsSync(path.join(notesDir, 'todo.TXT')), 'Needs a case-sensitive drive')
  const lower = page.locator('li[data-file="todo.txt"]')
  const upper = page.locator('li[data-file="todo.TXT"]')
  const title = page.locator('nav h1')

  await expect(lower).toBeVisible()
  fs.writeFileSync(path.join(notesDir, 'todo.TXT'), 'upper')
  await page.click('#refreshButton')
  await expect(upper).toHaveAttribute('data-extension', '.TXT')
  await expect(lower).not.toHaveAttribute('data-extension')
  await upper.click()
  await expect(title).toHaveText('todo.TXT')
  await expect(page.locator('#fileEditor')).toHaveValue('upper')

  // the label goes away with the other note
  await lower.click()
  await expect(title).toHaveText('todo.txt')
  await answerDialogs(1)
  await page.click('#removeFile')
  await expect(upper).not.toHaveAttribute('data-extension')
  expect(fs.readdirSync(notesDir)).toEqual(['todo.TXT'])
  await upper.click()
  await expect(title).toHaveText('todo.txt')
})

test('edits lists and checklists in markdown notes', async () => {
  await launch({ 'checklist.md': '- [ ] milk' })
  const editor = page.locator('#fileEditor')
  await note('checklist').click()
  await editor.focus()
  await editor.evaluate(el => el.setSelectionRange(el.value.length, el.value.length))

  // enter adds an unchecked item, and enter on an empty item ends the list
  await page.keyboard.press('Enter')
  await page.keyboard.type('eggs')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(editor).toHaveValue('- [ ] milk\n- [ ] eggs\n')

  // the shortcut toggles the item at the cursor, and clicking a box toggles its item
  await editor.evaluate(el => el.setSelectionRange(3, 3))
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(editor).toHaveValue('- [x] milk\n- [ ] eggs\n')
  await expect(async () => {
    await page.locator('#listMarks .checkbox').nth(1).hover({ force: true })
    await expect(editor).toHaveCSS('cursor', 'pointer', { timeout: 500 })
  }).toPass()
  await page.locator('#listMarks .checkbox').nth(1).click({ force: true })
  await expect(editor).toHaveValue('- [x] milk\n- [x] eggs\n')
  await expect(page.locator('#listMarks .checkbox.done')).toHaveCount(2)

  // clicking a box left the cursor where it was, and tab and shift tab indent and outdent items
  await expect(editor).toHaveJSProperty('selectionStart', 3)
  await editor.evaluate(el => el.setSelectionRange(el.value.indexOf('eggs'), el.value.indexOf('eggs')))
  await page.keyboard.press('Tab')
  await expect(editor).toHaveValue('- [x] milk\n  - [x] eggs\n')
  await page.keyboard.press('Shift+Tab')
  await expect(editor).toHaveValue('- [x] milk\n- [x] eggs\n')

  // and it's all undoable like typing
  await page.keyboard.press('ControlOrMeta+z')
  await expect(editor).toHaveValue('- [x] milk\n  - [x] eggs\n')

  // a double click on a box toggles it twice and leaves the next click working
  const box = page.locator('#listMarks .checkbox').first()
  await box.dblclick({ force: true })
  await expect(editor).toHaveValue('- [x] milk\n  - [x] eggs\n')
  await box.click({ force: true })
  await expect(editor).toHaveValue('- [ ] milk\n  - [x] eggs\n')

  // typing a box adds the space it needs
  await editor.evaluate(el => el.setSelectionRange(el.value.length, el.value.length))
  await page.keyboard.type('- [ ]bread')
  await expect(editor).toHaveValue('- [ ] milk\n  - [x] eggs\n- [ ] bread')
  await expect(page.locator('#listMarks .checkbox')).toHaveCount(3)
})

test('deletes the selected note', async () => {
  await launch({ 'keep.txt': '', 'remove.txt': '' })

  await note('remove').click()
  await note('keep').dispatchEvent('contextmenu')
  await answerDialogs(1)
  await page.click('#removeFile')

  await expect(page.locator('#fileNames li')).toHaveText(['keep'])
  await expect(page.locator('nav h1')).toHaveText('txt-notes')
  expect(fs.readdirSync(notesDir)).toEqual(['keep.txt'])
})

test('refreshes notes changed outside of the app', async () => {
  await launch({ 'open.txt': 'before' })
  await note('open').click()
  const modified = await page.locator('#lastModified').textContent()

  fs.writeFileSync(path.join(notesDir, 'open.txt'), 'after')
  fs.writeFileSync(path.join(notesDir, 'new.txt'), '')
  await page.click('#refreshButton')
  await expect(page.locator('#fileEditor')).toHaveValue('after')
  await expect(page.locator('#lastModified')).not.toHaveText(modified)
  await expect(note('new')).toBeVisible()

  fs.unlinkSync(path.join(notesDir, 'open.txt'))
  await page.click('#refreshButton')
  await expect(page.locator('#fileNames li')).toHaveText(['new'])
  await expect(page.locator('#fileEditor')).toHaveValue('')
})

test('searches note names and contents', async () => {
  await launch({ 'groceries.txt': 'milk', 'todo.txt': 'buy MILK', 'other.txt': '' })
  const search = page.locator('#search')

  await search.fill('milk')
  await expect(page.locator('#fileNames li')).toHaveText(['groceries', 'todo'])

  await search.fill('other')
  await expect(page.locator('#fileNames li')).toHaveText(['other'])

  await page.keyboard.press('Escape')
  await expect(page.locator('#fileNames li')).toHaveCount(3)

  // adding a note from the context menu goes back to the full list
  await search.fill('milk')
  await expect(page.locator('#fileNames li')).toHaveCount(2)
  await contextMenu('todo', 'newFile')
  await page.locator('.fileNameEdit').fill('fresh')
  await page.keyboard.press('Enter')
  await expect(page.locator('#fileNames li')).toHaveText(['fresh', 'groceries', 'todo', 'other'])
  await expect(search).toHaveValue('')
})

test('opens the context menu for the clicked note', async () => {
  test.skip(process.platform !== 'darwin', 'Ctrl+click only opens the context menu on macOS')
  await launch({ 'first.txt': '', 'second.txt': '' })
  await app.evaluate(({ dialog, Menu }) => {
    Menu.prototype.popup = function () { globalThis.contextMenu = this }
    dialog.showMessageBox = async options => {
      globalThis.message = options.message
      return { response: 0 }
    }
  })
  const deleteFrom = async (name, options) => {
    await app.evaluate(() => { globalThis.contextMenu = null })
    await note(name).click(options)
    await expect.poll(() => app.evaluate(() => !!globalThis.contextMenu)).toBe(true)
    await app.evaluate(() => globalThis.contextMenu.items.find(item => item.label === 'Delete').click())
  }

  await deleteFrom('first', { button: 'right' })
  await expect.poll(() => app.evaluate(() => globalThis.message)).toBe('Are you sure you want to delete first.txt?')
  await deleteFrom('second', { modifiers: ['Control'] })
  await expect.poll(() => app.evaluate(() => globalThis.message)).toBe('Are you sure you want to delete second.txt?')
})

test('closes after the page crashes', async () => {
  await launch({ 'note.txt': '' })
  const closed = new Promise(resolve => app.once('close', resolve))

  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    window.webContents.once('render-process-gone', () => setTimeout(() => window.close()))
    window.webContents.forcefullyCrashRenderer()
  })

  await closed
  app = null
})

test('keeps search results in sync with changes to notes', async () => {
  await launch({ 'milk a.txt': '', 'milk b.txt': '', 'milk c.txt': '', 'other.txt': '' })
  const list = page.locator('#fileNames li')
  await page.locator('#search').fill('milk')
  await expect(list).toHaveText(['milk a', 'milk b', 'milk c'])

  await note('milk c').click()
  await page.locator('#fileEditor').fill('edited')
  await page.click('#saveFile')
  await expect(list).toHaveText(['milk c', 'milk a', 'milk b'])

  await contextMenu('milk a', 'renameFile')
  await page.locator('.fileNameEdit').fill('milk d')
  await page.keyboard.press('Enter')
  await expect(list).toHaveText(['milk d', 'milk c', 'milk b'])

  await answerDialogs(1)
  await page.click('#removeFile')
  await expect(list).toHaveText(['milk c', 'milk b'])

  // pinning redraws the results, which shouldn't bring back the deleted note
  await contextMenu('milk b', 'togglePin')
  await expect(note('milk b')).toHaveAttribute('data-pinned')
  await expect(list).toHaveText(['milk b', 'milk c'])

  await page.keyboard.press('Escape')
  await expect(list).toHaveText(['milk b', 'milk c', 'other'])
})

test('finds text within the open note', async () => {
  await launch({ 'note.txt': 'one Apple\ntwo\nthree apple pie' })
  await note('note').click()

  await clickMenu('Edit', 'Find…')
  await expect(page.locator('#findInput')).toBeFocused() // the menu reaches the page asynchronously
  await expect(page.locator('#findCount')).toHaveText('No results')
  await page.keyboard.type('apple')
  await expect(page.locator('#findCount')).toHaveText('1 of 2')
  await expect(page.locator('#findHighlights mark')).toHaveText(['Apple', 'apple'])

  await page.keyboard.press('Enter')
  await expect(page.locator('#findCount')).toHaveText('2 of 2')

  // closing the find bar selects the current match in the editor
  await page.keyboard.press('Escape')
  await expect(page.locator('#findBar')).toBeHidden()
  expect(await page.locator('#fileEditor').evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([20, 25])
})

test('asks before discarding unsaved edits', async () => {
  await launch({ 'first.txt': 'one', 'second.txt': 'two' })
  await note('first').click()
  await page.locator('#fileEditor').fill('unsaved')

  await answerDialogs(2) // cancel
  await note('second').click()
  await expect(page.locator('#fileEditor')).toHaveValue('unsaved')

  await answerDialogs(1) // don't save
  await note('second').click()
  await expect(page.locator('#fileEditor')).toHaveValue('two')
  expect(readNote('first')).toBe('one')
})

test('keeps UTF-16 notes UTF-16 when saving', async () => {
  const utf16 = text => Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')])
  await launch({ 'wide.txt': utf16('héllo') })

  await note('wide').click()
  await expect(page.locator('#fileEditor')).toHaveValue('héllo')
  await page.locator('#fileEditor').fill('héllo ✓')
  await page.click('#saveFile')

  await expect(note('wide')).not.toHaveClass(/edited/)
  expect(fs.readFileSync(path.join(notesDir, 'wide.txt'))).toEqual(utf16('héllo ✓'))
})

test('keeps older encodings and line endings when saving', async () => {
  // € and é as windows-1252 bytes, which aren't valid utf8
  const windows1252 = (...text) => Buffer.from(text.join(''), 'latin1')
  await launch({ 'old.txt': windows1252('\x80 caf\xE9\r\ntwo') })
  const editor = page.locator('#fileEditor')
  const bytes = () => fs.readFileSync(path.join(notesDir, 'old.txt'))

  await note('old').click()
  await expect(editor).toHaveValue('€ café\ntwo')

  // undoing an edit counts as unedited despite the line endings
  await editor.fill('changed')
  await editor.fill('€ café\ntwo')
  await expect(note('old')).not.toHaveClass(/edited/)

  await editor.fill('€ café\nthree')
  await page.click('#saveFile')
  await expect(note('old')).not.toHaveClass(/edited/)
  expect(bytes()).toEqual(windows1252('\x80 caf\xE9\r\nthree'))

  // characters the old encoding doesn't have switch the note to utf8
  await editor.fill('café ✓\n')
  await page.click('#saveFile')
  await expect(note('old')).not.toHaveClass(/edited/)
  expect(bytes().toString()).toBe('café ✓\r\n')
})

test('asks before saving over changes made outside of the app', async () => {
  await launch({ 'shared.txt': 'before', 'other.txt': 'other' })
  const editor = page.locator('#fileEditor')
  await note('shared').click()
  await editor.fill('mine')
  fs.writeFileSync(path.join(notesDir, 'shared.txt'), 'theirs')

  await answerDialogs(1) // cancel
  await page.click('#saveFile')
  await expect(note('shared')).toHaveClass(/edited/)
  expect(readNote('shared')).toBe('theirs')

  await answerDialogs(0) // overwrite
  await page.click('#saveFile')
  await expect(note('shared')).not.toHaveClass(/edited/)
  expect(readNote('shared')).toBe('mine')

  // the app's own saves don't count as outside changes
  await answerDialogs(1)
  await editor.fill('mine again')
  await page.click('#saveFile')
  await expect(note('shared')).not.toHaveClass(/edited/)
  expect(readNote('shared')).toBe('mine again')
})

test('keeps edits when a save fails', async () => {
  await launch({ 'locked.txt': 'before', 'other.txt': 'other' })
  const editor = page.locator('#fileEditor')
  await note('locked').click()
  await editor.fill('edited')
  fs.chmodSync(path.join(notesDir, 'locked.txt'), 0o444)

  await app.evaluate(({ dialog }) => {
    globalThis.messages = []
    dialog.showMessageBox = async (...params) => {
      globalThis.messages.push(params.at(-1).message)
      return { response: 0 }
    }
  })
  await page.click('#saveFile')
  await expect.poll(() => app.evaluate(() => globalThis.messages)).toEqual(['Unable to save locked.txt.'])

  // typing back to the text that failed to save is still an unsaved edit
  await editor.fill('edited more')
  await editor.fill('edited')
  await expect(note('locked')).toHaveClass(/edited/)

  // choosing to save on the way to another note or out of the app stays put when it fails
  await note('other').click()
  await expect.poll(() => app.evaluate(() => globalThis.messages.length)).toBe(3)
  await expect(editor).toHaveValue('edited')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await expect.poll(() => app.evaluate(() => globalThis.messages.length)).toBe(5)
  await expect(editor).toHaveValue('edited')

  fs.chmodSync(path.join(notesDir, 'locked.txt'), 0o644) // Windows can't delete read-only files
})

test('never renames over a file outside of the list', async () => {
  await launch({ 'note.txt': 'mine' })
  const input = page.locator('.fileNameEdit')
  fs.writeFileSync(path.join(notesDir, 'taken.txt'), 'theirs')

  await contextMenu('note', 'renameFile')
  await input.fill('taken')
  await page.keyboard.press('Enter')
  await expect.poll(() => input.evaluate(el => el.validationMessage)).toBe('This name matches another file')
  expect(readNote('note')).toBe('mine')
  expect(readNote('taken')).toBe('theirs')

  // another name still works
  await input.fill('free')
  await page.keyboard.press('Enter')
  await expect(note('free')).toBeVisible()
  expect(readNote('free')).toBe('mine')
})

test('skips files that cannot be read', async () => {
  test.skip(process.platform === 'win32', 'Windows needs special permission to create symlinks')
  await launch({ 'good.txt': 'one' })
  fs.symlinkSync(path.join(dir, 'missing.txt'), path.join(notesDir, 'broken.txt'))

  await app.close()
  await start()
  await expect(page.locator('#fileNames li')).toHaveText(['good'])
})

test('only allows typing when a note is open', async () => {
  await launch({ 'note.txt': 'one' })
  const editor = page.locator('#fileEditor')

  await editor.click()
  await page.keyboard.type('lost')
  await expect(editor).toHaveValue('')

  await note('note').click()
  await expect(editor).toBeEditable()
  await answerDialogs(1)
  await page.click('#removeFile')
  await expect(editor).not.toBeEditable()
})

test('shows note names as text rather than HTML', async () => {
  test.skip(process.platform === 'win32', 'Windows file names cannot contain < or >')
  await launch({ '<b>bold<b>.txt': '' })

  await note('<b>bold<b>').click()
  await expect(page.locator('nav h1')).toHaveText('<b>bold<b>.txt')
})

test('pins notes to the top of the list', async () => {
  await launch({ 'newer.txt': '', 'older.txt': '', 'oldest.txt': '' })
  const list = page.locator('#fileNames li')

  await contextMenu('oldest', 'togglePin')
  await expect(list).toHaveText(['oldest', 'newer', 'older'])

  // new notes are named where they'll appear, below pinned ones
  await page.click('#addFile')
  await expect(list.nth(1).locator('.fileNameEdit')).toBeVisible()
  await page.keyboard.press('Escape')

  // saved notes move up to just below pinned ones
  await note('older').click()
  await page.locator('#fileEditor').fill('edited')
  await page.click('#saveFile')
  await expect(list).toHaveText(['oldest', 'older', 'newer'])

  // pins follow renames and are remembered across restarts
  await contextMenu('oldest', 'renameFile')
  await page.locator('.fileNameEdit').fill('renamed')
  await page.keyboard.press('Enter')
  await app.close()
  await start()
  await expect(page.locator('#fileNames li')).toHaveText(['renamed', 'older', 'newer'])
  await expect(note('renamed')).toHaveAttribute('data-pinned')
  await expect(page.locator('nav h1')).toHaveText('renamed.txt') // last opened note is reopened

  await contextMenu('renamed', 'togglePin')
  await expect(note('renamed')).not.toHaveAttribute('data-pinned')
})

test('sorts notes by date or name', async () => {
  await launch({ 'note10.txt': '', 'beta.txt': '', 'note2.txt': '' })
  const list = page.locator('#fileNames li')
  const sortBy = async label => {
    await openMenu('#sortButton')
    await app.evaluate((_, label) => globalThis.menu.items.find(item => item.label === label).click(), label)
  }

  await expect(list).toHaveText(['note10', 'beta', 'note2'])
  await sortBy('Date Modified, Oldest First')
  await expect(list).toHaveText(['note2', 'beta', 'note10'])

  // saved notes move to where they now belong
  await note('note2').click()
  await page.locator('#fileEditor').fill('edited')
  await page.click('#saveFile')
  await expect(list).toHaveText(['beta', 'note10', 'note2'])

  // names sort with numbers in order, keeping pinned notes on top
  await sortBy('Name, A to Z')
  await expect(list).toHaveText(['beta', 'note2', 'note10'])
  await sortBy('Name, Z to A')
  await expect(list).toHaveText(['note10', 'note2', 'beta'])
  await contextMenu('beta', 'togglePin')
  await expect(list).toHaveText(['beta', 'note10', 'note2'])

  // the order is remembered across restarts
  await app.close()
  await start()
  await expect(page.locator('#fileNames li')).toHaveText(['beta', 'note10', 'note2'])
})

test('adds dropped txt files as notes', async () => {
  await launch({ 'dropped.TXT': 'already here' })
  const outside = path.join(dir, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'dropped.TXT'), 'from outside')
  fs.writeFileSync(path.join(outside, 'image.png'), '')
  fs.mkdirSync(path.join(outside, 'folder.txt')) // a folder named like a note is skipped

  // drop real files through the devtools protocol so they carry their paths
  const cdp = await page.context().newCDPSession(page)
  const data = { items: [], files: ['folder.txt', 'dropped.TXT', 'image.png'].map(name => path.join(outside, name)), dragOperationsMask: 1 }
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, x: 100, y: 100, data })
  }

  await expect(page.locator('#fileNames li')).toHaveText(['dropped (2)', 'dropped'])
  await expect(page.locator('#fileEditor')).toHaveValue('from outside')
  expect(fs.readdirSync(notesDir).sort()).toEqual(['dropped (2).txt', 'dropped.TXT'])
})

test('switches between light and dark appearance', async () => {
  await launch({})
  const background = () => page.evaluate(() => window.getComputedStyle(document.body).backgroundColor)

  await clickMenu('View', 'Appearance', 'Dark')
  await expect.poll(background).toBe('rgb(54, 54, 54)')

  // the choice is remembered across restarts
  await clickMenu('View', 'Appearance', 'Light')
  await expect.poll(background).toBe('rgb(243, 243, 243)')
  await app.close()
  await start()
  await expect.poll(background).toBe('rgb(243, 243, 243)')

  // going back to following the system
  await clickMenu('View', 'Appearance', 'Match the system')
  expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system')
})

test('checks GitHub for a newer release', async () => {
  await launch({})
  await app.evaluate(({ dialog, shell }) => {
    globalThis.fetch = async () => ({ json: async () => ({ tag_name: globalThis.latestTag, html_url: 'https://github.com/release' }) })
    dialog.showMessageBox = async options => {
      globalThis.message = options.message
      return { response: 0 }
    }
    shell.openExternal = url => { globalThis.openedUrl = url }
  })
  const message = () => app.evaluate(() => globalThis.message)

  // 0.10.0 sorts before 0.4.0 as text, so this also checks versions compare numerically
  await app.evaluate(() => { globalThis.latestTag = 'v0.10.0' })
  await clickMenu('Help', 'Check for Updates…')
  await expect.poll(message).toBe('txt-notes 0.10.0 is available.')
  expect(await app.evaluate(() => globalThis.openedUrl)).toBe('https://github.com/release')

  const current = await app.evaluate(({ app }) => app.getVersion())
  await app.evaluate((app, current) => { globalThis.latestTag = 'v' + current }, current)
  await clickMenu('Help', 'Check for Updates…')
  await expect.poll(message).toBe(`txt-notes ${current} is the latest version.`)
})

test('exports a note under a new name', async () => {
  await launch({ 'note.txt': 'exported text' })
  const exported = path.join(dir, 'renamed copy.md')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async (window, options) => {
      globalThis.exportFormats = options.filters.flatMap(filter => filter.extensions)
      return { canceled: false, filePath }
    }
  }, exported)

  await contextMenu('note', 'exportNote')
  // the file exists before the copy finishes, and Windows locks it until then
  await expect(() => expect(fs.readFileSync(exported, 'utf8')).toBe('exported text')).toPass()
  expect(await app.evaluate(() => globalThis.exportFormats)).toEqual(['txt', 'md'])
})

test('keeps both panes on screen in small windows', async () => {
  await launch({ 'note.txt': '' })
  const width = selector => page.locator(selector).evaluate(element => element.offsetWidth)
  const resize = size => app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), size)
  const dragGutter = async x => {
    const gutter = await page.locator('.gutter').boundingBox()
    await page.mouse.move(gutter.x + 1, 300)
    await page.mouse.down()
    await page.mouse.move(x, 300, { steps: 5 })
    await page.mouse.up()
  }

  await resize([1000, 600])
  await expect.poll(() => width('#grid')).toBe(1000)

  // the computer's own mouse pointer can interrupt a drag, so try again if it does
  await expect(async () => {
    await dragGutter(1)
    expect(await width('#txtFileList')).toBe(120)
  }).toPass()

  await expect(async () => {
    await dragGutter(800)
    expect(await width('#txtFileList')).toBeGreaterThan(700)
  }).toPass()
  const chosen = await width('#txtFileList')

  await resize([500, 500])
  await expect.poll(() => width('#txtFileView')).toBeGreaterThanOrEqual(248)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(500)

  // the chosen width comes back once there's room for it
  await resize([1000, 600])
  await expect.poll(() => width('#txtFileList')).toBe(chosen)
})

test('finishes saving settings before quitting', async () => {
  await launch({ 'note.txt': '' })
  const settingsFile = path.join(dir, 'userData', 'config.json')
  const closed = new Promise(resolve => app.once('close', resolve))

  page.evaluate(() => {
    for (let i = 1; i <= 100; i++) {
      window.electron.storeSet('columnSize', `${i}px 2px 1fr`)
    }
    window.electron.exitApp()
  }).catch(() => {}) // the page closes before this can answer

  await closed
  app = null
  expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).columnSize).toBe('100px 2px 1fr')
})

test('switches between saved notes folders', async () => {
  await launch({ 'first.txt': '' })
  const other = path.join(dir, 'other')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, 'second.txt'), '')
  await app.evaluate(({ dialog }, other) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [other] })
  }, other)

  const folderMenu = async () => {
    await openMenu('#changeBaseDir')
    return app.evaluate(() => globalThis.menu.items.filter(item => item.visible).map(item => item.label))
  }
  const clickItem = (...indexes) => app.evaluate((_, indexes) => {
    indexes.reduce((menu, i) => menu.items[i].submenu ?? menu.items[i], globalThis.menu).click()
  }, indexes)

  await note('first').click()
  expect(await folderMenu()).toEqual(['tmp', '', 'Add Folder…'])
  await clickItem(2)
  await expect(note('second')).toBeVisible()
  await expect(note('first')).toHaveCount(0)

  // each folder reopens its last note
  await note('second').click()
  expect(await folderMenu()).toEqual(['tmp', 'other', '', 'Add Folder…', 'Remove from List'])
  await clickItem(0)
  await expect(page.locator('nav h1')).toHaveText('first.txt')

  await folderMenu()
  await clickItem(4, 0)
  await expect.poll(folderMenu).toEqual(['tmp', '', 'Add Folder…'])
})

test('asks for a notes folder when the saved one is missing', async () => {
  await launch({ 'first.txt': '' }, { baseDir: path.join(os.tmpdir(), 'txt-notes-missing-folder') })
  await app.evaluate(({ dialog }, notesDir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [notesDir] })
  }, notesDir)

  // the header still moves the window
  await expect(page.locator('header nav')).toHaveCSS('app-region', 'drag')

  await page.click('#dirPicker')
  await expect(note('first')).toBeVisible()
})

test('shows notes in the file browser', async () => {
  await launch({ 'found.txt': '' })
  await app.evaluate(({ shell }) => {
    shell.showItemInFolder = filePath => { globalThis.shownPath = filePath }
  })

  await contextMenu('found', 'showInFolder')
  await expect.poll(() => app.evaluate(() => globalThis.shownPath)).toBe(path.join(notesDir, 'found.txt'))
})
