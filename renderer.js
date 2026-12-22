import Split from './node_modules/split-grid/dist/split-grid.mjs'

(async () => {
  const electron = window.electron
  const main = document.getElementsByTagName('main')[0]

  // the root directory of notes
  let baseDir

  // file currently being right clicked
  let rightClickCache

  // when in file rename mode lock ability to select other files
  let lockSelection

  // cancels the add or rename file name input that is currently open, if any
  let cancelNameEdit

  // side panel that includes all the file names
  let fileNameContainer

  // array of elements that refer to file names
  let fileList

  // title in main navigation
  let noteTitle

  // main text editor
  let fileViewer

  // last modified field above the text editor
  let lastModified

  // find bar for searching within the open note, and the highlights behind the editor
  let findBar
  let findInput
  let findCount
  let findHighlights

  // checkboxes and dimming drawn over checklist items in markdown notes
  let listMarks

  // start and end offsets of find matches in the open note, and which one is current
  let findMatches = []
  let findIndex = 0

  // the note list width that was chosen, which narrow windows can temporarily override
  let listWidth

  // narrowest the note list and editor can get
  const minListWidth = 120
  const minEditorWidth = 250

  // printable area
  let printArea

  // current selected file
  let currentFile

  // app state when new file name is being typed
  let addingFile

  // search input
  let searchInput

  // array of txt files that meet search criteria
  let searchFiles = []

  // map of txt files in watched folder, keyed by file name
  let txtFiles = new Map()

  // file names of notes that only differ by the case of their extension
  let lookalikes = new Set()

  // file names of notes pinned to the top of the list
  let pinned = new Set()

  // rename in progress, if any
  let renaming

  // pull the baseDir from the store
  baseDir = await electron.storeGet('baseDir')

  // notes folders to switch between, starting with the one in use
  const folders = await electron.storeGet('folders') || []
  if (baseDir && !folders.includes(baseDir)) {
    folders.unshift(baseDir)
  }

  // pinned notes in each notes folder
  const pinnedNotes = await electron.storeGet('pinnedNotes') || {}

  // last opened note in each notes folder
  const lastFiles = await electron.storeGet('lastFiles') || {}

  // order of the note list, newest first unless changed from the sort button
  let sortOrder = await electron.storeGet('sortOrder') || 'modifiedDesc'

  // compares names the way people read them, so note2 comes before note10
  const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

  // listen to events fired by the main process
  electron.listen(async (event, message, value) => {
    switch (message) {
      case 'switchFolder':
        await switchFolder(value)
        break
      case 'addFolder':
        await baseDirHandler()
        break
      case 'removeFolder':
        folders.splice(folders.indexOf(value), 1)
        electron.storeSet('folders', folders)
        break
      case 'sortNotes':
        sortOrder = value
        electron.storeSet('sortOrder', sortOrder)
        await reloadFileList(searchInput.value ? searchFiles : Array.from(txtFiles.values()))
        break
      case 'confirmClose':
        await confirmClose()
        break
      case 'save':
        // only init save when the file was edited
        if (currentFile?.edited) {
          await saveFile()
        }
        break
      case 'print':
        // only try printing when looking at a file
        if (currentFile) {
          // this nonsense is necessary because of https://stackoverflow.com/a/4611247
          // TODO: Consider replacing the textarea with a contenteditable element
          printArea.innerText = fileViewer.value

          await electron.printNote()
        }
        break
      case 'copyFileName':
        await copyFileNameHandler()
        break
      case 'togglePin':
        if (rightClickCache) {
          await togglePin(rightClickCache.dataset.file)
        }
        break
      case 'exportNote':
        if (rightClickCache) {
          await electron.exportNote(baseDir, rightClickCache.dataset.file)
        }
        break
      case 'showInFolder':
        if (rightClickCache) {
          await electron.showInFolder(baseDir, rightClickCache.dataset.file)
        }
        break
      case 'newFile':
        await addHandler()
        break
      case 'newMarkdownFile':
        await addHandler('.md')
        break
      case 'renameFile':
        // spin up a save confirmation if the file to be renamed has unsaved changed
        if (currentFile && currentFile.edited) {
          const result = await electron.confirmNavigateAway(displayName(currentFile.name))

          if (result.response === 0) { // yes
            if (await saveFile()) {
              renameFileHandler()
            }
          } else if (result.response === 2) { // cancel
            return false
          } else { // no
            clearSelection()
            renameFileHandler()
          }
        } else {
          renameFileHandler()
        }
        break
      case 'deleteFile':
        await removeHandler(rightClickCache)
        break
      case 'find':
        openFind()
        break
      case 'findNext':
        stepFind(1)
        break
      case 'findPrevious':
        stepFind(-1)
        break
    }
  })

  /**
   * Class representing the currently selected file
   */
  class SelectedFile {
    /**
     * Initialize file selection
     * @param {object} file - Element representing a file
     */
    constructor (file) {
      this.element = file
      this.name = file.dataset.file
      this.markdown = isMarkdown(this.name) // markdown notes get the list editing features
      const note = txtFiles.get(this.name)
      this.content = note.content
      this.modifyDate = note.dateCode
      this.edited = false

      // save reference to newly selected file
      lastFiles[baseDir] = this.name
      electron.storeSet('lastFiles', lastFiles)
    }

    /**
     * Set a new element to represent selected file
     * @param {object} element - Element representing a file
     */
    setElement (element) {
      this.element = element
    }

    /**
     * Set a new representation of file content
     * @param {string} newContent - The new file content
     */
    setContent (newContent) {
      this.content = newContent
      const note = txtFiles.get(this.name)
      if (note) {
        note.content = newContent
        note.searchContent = newContent.toLowerCase()
      }
    }

    /**
     * Set a new last modified time for file
     * @param {string} newDate - Unix datestamp
     */
    setModifyDate (newDate) {
      this.modifyDate = newDate
      const note = txtFiles.get(this.name)
      if (note) {
        note.dateCode = newDate
      }
    }

    /**
     * Set editing status of file
     * @param {boolean} param - Whether or not there is file editing in progress
     */
    setEdited (param) {
      this.edited = param
    }
  }

  // handle click events
  window.addEventListener('click', async event => {
    // file in the list
    if (event.target.className.includes('fileName')) {
      await fileClickHandler(event)
    } else {
      switch (event.target.id) {
        // initial directory picker button
        case 'dirPicker':
          await baseDirHandler()
          break

        // add file button
        case 'addFile':
          await addHandler()
          break

        // remove file button
        case 'removeFile':
          await removeHandler(currentFile?.element)
          break

        // save file button
        case 'saveFile':
          await saveButtonHandler()
          break

        // refresh button
        case 'refreshButton':
          await clearSearch()
          await refreshButtonHandler()
          break

        // sort button
        case 'sortButton': {
          const button = event.target.getBoundingClientRect()
          await electron.sortMenu(sortOrder, Math.round(button.left), Math.round(button.bottom))
          break
        }

        // change directory button
        case 'changeBaseDir': {
          const button = event.target.getBoundingClientRect()
          await electron.folderMenu(folders, baseDir, Math.round(button.left), Math.round(button.bottom))
          break
        }

        // find bar buttons
        case 'findPrevious':
          stepFind(-1)
          break
        case 'findNext':
          stepFind(1)
          break
        case 'findClose':
          closeFind()
          break
      }
    }
  })

  window.addEventListener('resize', fitColumns)

  window.addEventListener('contextmenu', async event => {
    await electron.elementIsFile(elementIsFile(event.target), elementIsFileList(event.target), event.target.hasAttribute('data-pinned'))
  })

  // find highlights wait for a pause in typing, since laying out a very long note's text for them is slow
  const updateFindSoon = debounce(updateFind, 150)

  // bind event listeners for editing textarea
  window.addEventListener('input', event => {
    if (event.target.id === 'fileEditor') {
      fileEditHandler(event)
      updateFindSoon(true)
    }
  })

  // bind event listener for various keyboard shortcuts
  window.addEventListener('keydown', keyboardShortcutHandler)

  // bind event listeners for dropping files into the app
  window.addEventListener('dragover', event => event.preventDefault())
  window.addEventListener('drop', dropHandler)

  // entry point
  await configCheck()

  /**
   * Check if a base directory has been selected before starting the app
   */
  async function configCheck () {
    // first check if there's a configured baseDir
    if (!baseDir) {
      await startAppBaseForm()
    } else {
      await initView()
    }
  }

  /**
   * Directory picker form view
   */
  async function startAppBaseForm () {
    // clear caches
    main.innerHTML = ''
    txtFiles.clear()
    searchFiles = []
    rightClickCache = null
    currentFile = null
    fileNameContainer = null
    fileList = null
    fileViewer = null
    lastModified = null
    searchInput = null

    const compiledTemplate = await electron.renderTemplate('dirPickerTemplate')
    main.innerHTML = compiledTemplate
  }

  /**
   * Main application view
   */
  async function initView () {
    const model = {}

    // clear caches
    currentFile = null
    main.innerHTML = ''
    rightClickCache = null

    // pins are needed first since they affect sorting
    pinned = new Set(pinnedNotes[baseDir])

    // build list of notes in base directory, or kick back to directory picker form if it can't be read
    try {
      txtFiles = await gatherNotes()
    } catch {
      await startAppBaseForm()
      return
    }

    // render template with the list of notes
    model.txtFiles = listModel(Array.from(txtFiles.values()))
    const newTemplate = await electron.renderTemplate('mainTemplate', model)
    main.innerHTML = newTemplate

    // style main navigation based on platform
    const mainNav = document.querySelector('nav')
    if (await electron.platform() === 'darwin') {
      mainNav.classList.add('darwin-nav')
    }

    // grab a reference to file list and text area
    const grid = document.querySelector('#grid')
    noteTitle = document.querySelector('nav h1')
    fileList = document.querySelectorAll('#fileNames li')
    fileViewer = document.querySelector('#fileEditor')
    lastModified = document.getElementById('lastModified')
    fileNameContainer = document.getElementById('fileNames')
    searchInput = document.getElementById('search')
    printArea = document.getElementById('printArea')
    findBar = document.getElementById('findBar')
    findInput = document.getElementById('findInput')
    findCount = document.getElementById('findCount')
    findHighlights = document.getElementById('findHighlights')
    listMarks = document.getElementById('listMarks')

    labelLookalikes()

    listWidth = parseInt(await electron.storeGet('columnSize')) || 200
    fitColumns()

    Split({
      columnGutters: [{
        track: 1,
        element: document.querySelector('.gutter')
      }],
      columnMinSizes: { 0: minListWidth, 2: minEditorWidth },
      onDragEnd: async () => {
        listWidth = parseInt(grid.style['grid-template-columns'])
        electron.storeSet('columnSize', grid.style['grid-template-columns'])
      }
    })

    // select last opened file before close if one exists
    if (lastFiles[baseDir]) {
      selectFile(lastFiles[baseDir])
    }

    // bind event listener to search input
    searchInput.addEventListener('input', debounce(searchHandler, 100))

    // bind event listeners for finding within the open note
    findInput.addEventListener('input', () => updateFindSoon())
    findInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        stepFind(event.shiftKey ? -1 : 1)
      } else if (event.key === 'Escape') {
        // keep escape from also clearing the note search
        event.stopPropagation()
        closeFind()
      }
    })
    fileViewer.addEventListener('scroll', () => {
      findHighlights.scrollTop = fileViewer.scrollTop
      listMarks.scrollTop = fileViewer.scrollTop
    })

    // list editing in markdown notes
    fileViewer.addEventListener('input', listInputHandler)
    fileViewer.addEventListener('input', showListMarks)
    fileViewer.addEventListener('keydown', listKeyHandler)
    fileViewer.addEventListener('click', listClickHandler)
    fileViewer.addEventListener('mousemove', event => fileViewer.classList.toggle('overCheckbox', !!checkboxAt(event)))

    // clicking a box leaves the cursor and selection where they were
    fileViewer.addEventListener('mousedown', event => {
      if (checkboxAt(event)) {
        event.preventDefault()
      }
    })
  }

  /**
   * Event handler for typing into the search field
   * @param {object} event - Input event
   */
  async function searchHandler (event) {
    let input = event.target.value

    // clear searchFiles global
    searchFiles = []

    if (input) {
      input = input.toLowerCase()

      for (const txt of txtFiles.values()) {
        // search name and file content
        if (txt.searchName.includes(input) || txt.searchContent.includes(input)) {
          searchFiles.push(txt)
        }
      }

      // spin up a save confirmation if a file is being edited
      if (currentFile && currentFile.edited) {
        const result = await electron.confirmNavigateAway(displayName(currentFile.name))

        if (result.response === 0 && await saveFile()) { // yes
          clearSelection()
          await reloadFileList(searchFiles)
        } else if (result.response !== 1) { // cancel, or the save didn't go through
          await clearSearch()
          return false
        } else { // no
          clearSelection()
          await reloadFileList(searchFiles)
        }
      } else {
        await reloadFileList(searchFiles)
      }
    } else {
      await reloadFileList(Array.from(txtFiles.values()))
    }
  }

  /**
   * Event handler for add file button or context menu item
   * @param {string} extension - Extension of the new file, unless one is typed
   */
  async function addHandler (extension = '.txt') {
    // track if a file name input already exists and disable the button if so
    if (addingFile) {
      return
    }

    // set app state to adding mode
    addingFile = true

    // start from the full list with no rename in progress
    cancelNameEdit?.()
    await clearSearch()

    // prevent files from being selected while a new one is being generated
    lockSelection = true

    // create the form input near where the note should appear when submitted
    const lineItem = document.createElement('li')
    const newFileInput = document.createElement('input')
    newFileInput.setAttribute('type', 'text')
    newFileInput.classList.add('fileNameEdit')
    lineItem.toggleAttribute('data-markdown', extension === '.md')
    lineItem.appendChild(newFileInput)
    fileNameContainer.insertBefore(lineItem, sortOrder === 'modifiedAsc' ? null : fileNameContainer.querySelector('li:not([data-pinned])'))
    newFileInput.focus()

    // fade out the text of surrounding elements
    fileNameContainer.classList.add('renaming')

    // clicking away will cancel add
    window.addEventListener('click', clickAwayAdd)

    // escape will cancel add even when the input loses focus
    cancelNameEdit = escapeAdd

    // bind event listeners to the file name input
    newFileInput.addEventListener('input', event => fileNameValidation(event, extension))
    newFileInput.addEventListener('keyup', async event => {
      const key = event.key

      if (event.target.value.trim() === '') {
        event.target.setCustomValidity('Please enter a file name')
      }

      event.target.reportValidity()

      // enter key indicates finished name
      if (key === 'Enter' && event.target.checkValidity()) {
        event.preventDefault()

        // set the new file name based on user input
        const [newFileValue, newExtension] = typedFileName(newFileInput.value, extension)
        const newFileName = newFileValue + newExtension

        // remove the input field and replace it with the file name
        newFileInput.remove()
        lineItem.classList.add('fileName')
        lineItem.textContent = newFileValue
        lineItem.dataset.file = newFileName
        lineItem.toggleAttribute('data-markdown', newExtension === '.md')

        // create the new file
        await electron.addNote(baseDir, newFileName)

        // allow files to be selected again
        lockSelection = false
        fileNameContainer.classList.remove('renaming')

        // add the note to the global list
        await addNote(newFileName)

        // reload the list
        await reloadFileList(Array.from(txtFiles.values()))

        // remove adding file state
        addingFile = false
        cancelNameEdit = null

        window.removeEventListener('click', clickAwayAdd)

        // select the new file and focus on the text editor
        selectFile(newFileName)
        fileViewer.focus()
      } else if (key === 'Escape') {
        // escape key indicates backing out of new file operation
        event.preventDefault()

        escapeAdd()
      }
    })

    /**
     * Event handler for clicking out of add operation
     * @param {object} event - Click event
     */
    function clickAwayAdd (event) {
      // exit add mode when clicking out of the input
      if (event.target !== newFileInput) {
        escapeAdd()
      }
    }

    /**
     * Cancel file creation in progress
     */
    function escapeAdd () {
      lockSelection = false
      lineItem.remove()
      fileNameContainer.classList.remove('renaming')
      window.removeEventListener('click', clickAwayAdd)
      addingFile = false
      cancelNameEdit = null
    }
  }

  /**
   * Event handler for clicking a file in the list
   * @param {object} event - Click event
   */
  async function fileClickHandler (event) {
    const element = event.target
    if (!lockSelection && (!currentFile || currentFile.name !== element.dataset.file)) {
      // bring up save dialog when navigating away from edited file
      if (currentFile && currentFile.edited) {
        // spin up confirmation dialog
        const result = await electron.confirmNavigateAway(displayName(currentFile.name))

        if (result.response === 0) { // yes
          if (await saveFile()) {
            await fileSelection()
          }
        } else if (result.response === 2) { // cancel
          return false
        } else { // no
          await fileSelection()
        }
      } else {
        await fileSelection()
      }
    }

    /**
     * Highlight selected file and remove highlight from other files
     */
    async function fileSelection () {
      // highlight selection
      element.classList.add('highlight')

      // remove highlighting from previous selection
      if (currentFile && currentFile.element !== event.target) {
        currentFile.element.classList.remove('highlight')
        currentFile.element.classList.remove('edited')
      }

      // store data about selected file
      currentFile = new SelectedFile(element)

      // populate modifiedDate field
      lastModified.removeAttribute('hidden')
      updateLastModified()

      // populate text editor with file content
      fileViewer.value = currentFile.content
      fileViewer.readOnly = false
      updateFind()
      showListMarks()

      // update window title
      showTitle()
    }
  }

  /**
   * Select a file in the list by name
   * @param {string} fileName - File name to select
   */
  function selectFile (fileName) {
    for (const file of fileList) {
      if (file.dataset.file === fileName) {
        file.click()
        break
      }
    }
  }

  /**
   * Remove highlighting from currently selected file and clear caches
   */
  function clearSelection () {
    if (currentFile) {
      currentFile.element.classList.remove('highlight')
      currentFile.element.classList.remove('edited')
    }

    currentFile = null
    lastModified.innerHTML = ''
    fileViewer.value = ''
    fileViewer.readOnly = true // typing needs a note to go to
    showListMarks()

    // reset the app title to the app name
    showTitle()

    closeFind()
  }

  /**
   * Open the find bar, searching for the editor's selected text if there is any
   */
  function openFind () {
    if (!currentFile) {
      return
    }

    const selected = fileViewer.value.slice(fileViewer.selectionStart, fileViewer.selectionEnd)
    if (selected && !selected.includes('\n')) {
      findInput.value = selected
    }

    findBar.hidden = false
    findHighlights.hidden = false
    findInput.focus()
    findInput.select()
    updateFind()
  }

  /**
   * Close the find bar and select the current match in the editor
   */
  function closeFind () {
    if (!findBar || findBar.hidden) {
      return
    }

    findBar.hidden = true
    findHighlights.hidden = true
    findHighlights.replaceChildren()

    // the note may have just been closed, leaving nothing to select
    if (currentFile) {
      const match = findMatches[findIndex]
      fileViewer.focus()
      if (match) {
        fileViewer.setSelectionRange(...match)
      }
    }
  }

  /**
   * Find matches for the find bar's text in the open note and highlight them
   * @param {boolean} editing - The note changed, so keep the current match and scroll position
   */
  function updateFind (editing) {
    if (!findBar || findBar.hidden) {
      return
    }

    // match the text literally and ignore case
    const query = findInput.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    findMatches = query ? [...fileViewer.value.matchAll(new RegExp(query, 'gi'))].map(match => [match.index, match.index + match[0].length]) : []

    // start from the first match after the cursor
    if (!editing) {
      findIndex = Math.max(findMatches.findIndex(([start]) => start >= fileViewer.selectionStart), 0)
    }

    findIndex = Math.min(findIndex, Math.max(findMatches.length - 1, 0))
    showMatches(!editing)
  }

  /**
   * Move to the next or previous find match, opening the find bar if needed
   * @param {number} step - 1 for the next match, -1 for the previous one
   */
  function stepFind (step) {
    // opening needs a note, and does nothing without one
    if (!findBar || findBar.hidden) {
      openFind()
    } else if (findMatches.length) {
      findIndex = (findIndex + step + findMatches.length) % findMatches.length
      showMatches(true)
    }
  }

  /**
   * Draw find matches behind the editor and show the match count
   * @param {boolean} scroll - Scroll the editor to the current match
   */
  function showMatches (scroll) {
    const text = fileViewer.value
    const nodes = []
    let last = 0

    for (const [index, [start, end]] of findMatches.entries()) {
      const mark = document.createElement('mark')
      mark.textContent = text.slice(start, end)
      if (index === findIndex) {
        mark.className = 'current'
      }
      nodes.push(text.slice(last, start), mark)
      last = end
    }

    // the trailing space keeps a final empty line as tall as it is in the editor
    nodes.push(text.slice(last) + ' ')
    findHighlights.replaceChildren(...nodes)

    const current = findHighlights.querySelector('.current')
    if (scroll && current) {
      fileViewer.scrollTop = current.offsetTop - fileViewer.clientHeight / 2
    }
    findHighlights.scrollTop = fileViewer.scrollTop

    findCount.textContent = findMatches.length ? `${findIndex + 1} of ${findMatches.length}` : 'No results'
  }

  // a checklist item: its indent and bullet, then the box with its mark
  const checkboxPattern = /^(\s*[-*+] )\[([ xX])\](?= |$)/

  // a list item: its indent and bullet, then the box if it's a checklist item
  const listPattern = /^(\s*[-*+] )(\[[ xX]\] )?/

  /**
   * Find the line around a position in the open note
   * @param {number} index - Position in the note
   * @returns {Array} - Start and end positions of the line
   */
  function lineAt (index) {
    const text = fileViewer.value
    const end = text.indexOf('\n', index)
    return [text.lastIndexOf('\n', index - 1) + 1, end === -1 ? text.length : end]
  }

  /**
   * Whether a line of the open note is inside a fenced code block, where lists aren't lists
   * @param {number} lineStart - Position of the start of the line
   * @returns {boolean} - If the line is inside a code block
   */
  function inCodeBlock (lineStart) {
    return (fileViewer.value.slice(0, lineStart).match(/^\s*(```|~~~)/gm) || []).length % 2 === 1
  }

  /**
   * Replace part of the open note the way typing would, so it can be undone and counts as an edit
   * @param {number} start - Start of the text to replace
   * @param {number} end - End of the text to replace
   * @param {string} text - Replacement text
   */
  function replaceText (start, end, text) {
    fileViewer.setSelectionRange(start, end)
    document.execCommand(text ? 'insertText' : 'delete', false, text)
  }

  /**
   * Keyboard handling for lists in markdown notes
   * @param {object} event - Keydown event
   */
  function listKeyHandler (event) {
    if (!currentFile?.markdown || event.isComposing || event.altKey) {
      return
    }

    const command = event.metaKey || event.ctrlKey

    if (event.key === 'Enter' && command) {
      event.preventDefault()
      toggleCheckboxes(fileViewer.selectionStart, fileViewer.selectionEnd)
    } else if (event.key === 'Enter' && !event.shiftKey) {
      continueList(event)
    } else if (event.key === 'Tab' && !command) {
      indentList(event)
    }
  }

  /**
   * Start a new list item when pressing enter in a list, or end the list on an empty item
   * @param {object} event - Keydown event
   */
  function continueList (event) {
    const caret = fileViewer.selectionStart
    const [lineStart, lineEnd] = lineAt(caret)
    const match = listPattern.exec(fileViewer.value.slice(lineStart, caret))

    if (caret !== fileViewer.selectionEnd || !match || inCodeBlock(lineStart)) {
      return
    }

    event.preventDefault()

    if (fileViewer.value.slice(lineStart, lineEnd).trim() === match[0].trim()) {
      // an empty item ends the list
      replaceText(lineStart, lineEnd, '')
    } else {
      // checklist items continue as unchecked ones
      replaceText(caret, caret, '\n' + match[1] + (match[2] ? '[ ] ' : ''))
    }
  }

  /**
   * Check or uncheck the checklist items on the lines between two positions
   * @param {number} start - Start of the selection
   * @param {number} end - End of the selection
   */
  function toggleCheckboxes (start, end) {
    const [blockStart] = lineAt(start)
    const [, blockEnd] = lineAt(Math.max(end, start))
    const lines = fileViewer.value.slice(blockStart, blockEnd).split('\n')
    const marks = lines.map(line => checkboxPattern.exec(line)?.[2]).filter(Boolean)

    if (!marks.length) {
      return
    }

    // check them all, unless they're all checked already
    const mark = marks.includes(' ') ? 'x' : ' '
    replaceText(blockStart, blockEnd, lines.map(line => line.replace(checkboxPattern, `$1[${mark}]`)).join('\n'))

    // checking doesn't change the text's length, so the selection stays put
    fileViewer.setSelectionRange(start, end)
  }

  /**
   * Find the checkbox under the mouse, since the boxes are drawn over the editor without taking the mouse
   * @param {object} event - Mouse event
   * @returns {object} - The box element, if there is one
   */
  function checkboxAt (event) {
    return [...listMarks.querySelectorAll('.checkbox')].find(box => {
      const { left, right, top, bottom } = box.getBoundingClientRect()
      return event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom
    })
  }

  /**
   * Check or uncheck a checklist item when its box is clicked
   * @param {object} event - Click event
   */
  function listClickHandler (event) {
    const box = checkboxAt(event)

    if (box) {
      const { selectionStart, selectionEnd } = fileViewer
      fileViewer.focus()
      toggleCheckboxes(Number(box.dataset.index), Number(box.dataset.index))
      fileViewer.setSelectionRange(selectionStart, selectionEnd)
    }
  }

  /**
   * Add the space a checklist item needs after its box, so typing straight on doesn't undo it
   * @param {object} event - Input event
   */
  function listInputHandler (event) {
    const caret = fileViewer.selectionStart
    const [lineStart] = lineAt(caret)

    if (currentFile?.markdown && event.data === ']' && /^\s*[-*+] \[[ xX]\]$/.test(fileViewer.value.slice(lineStart, caret)) &&
      !/^ /.test(fileViewer.value.slice(caret)) && !inCodeBlock(lineStart)) {
      replaceText(caret, caret, ' ')
    }
  }

  /**
   * Indent or outdent the list items on the selected lines with tab and shift tab
   * @param {object} event - Keydown event
   */
  function indentList (event) {
    const { selectionStart: start, selectionEnd: end } = fileViewer
    const [blockStart] = lineAt(start)
    const [, blockEnd] = lineAt(end)
    const lines = fileViewer.value.slice(blockStart, blockEnd).split('\n')

    // tab moves focus as usual outside of lists
    if (!lines.some(line => listPattern.test(line))) {
      return
    }

    event.preventDefault()
    const indented = lines.map(line => !listPattern.test(line) ? line : event.shiftKey ? line.replace(/^( {1,2}|\t)/, '') : '  ' + line)
    const firstShift = indented[0].length - lines[0].length
    replaceText(blockStart, blockEnd, indented.join('\n'))

    // keep the cursor or selection on the same text
    const length = indented.join('\n').length - (blockEnd - blockStart)
    fileViewer.setSelectionRange(Math.max(start + firstShift, blockStart), end + length)
  }

  /**
   * Draw checkboxes over checklist items and dim the finished ones in markdown notes
   */
  function showListMarks () {
    const text = fileViewer.value

    listMarks.hidden = !currentFile?.markdown || !/^\s*[-*+] \[[ xX]\]/m.test(text)
    if (listMarks.hidden) {
      listMarks.replaceChildren()
      return
    }

    const nodes = []
    let plain = ''
    let fenced = false
    let lineStart = 0

    for (const line of text.split('\n')) {
      fenced = /^\s*(```|~~~)/.test(line) ? !fenced : fenced
      const match = !fenced && checkboxPattern.exec(line)

      if (match) {
        const done = match[2] !== ' '
        const box = document.createElement('span')
        box.className = done ? 'checkbox done' : 'checkbox'
        box.textContent = line.slice(match[1].length, match[0].length)
        box.dataset.index = lineStart + match[1].length

        // finished items are dimmed, apart from their box
        const dim = part => {
          const span = document.createElement('span')
          span.className = 'checkedItem'
          span.textContent = part
          return span
        }

        nodes.push(plain, done ? dim(match[1]) : match[1], box, done ? dim(line.slice(match[0].length)) : line.slice(match[0].length))
        plain = ''
      } else {
        plain += line
      }
      plain += '\n'
      lineStart += line.length + 1
    }

    // the trailing space keeps a final empty line as tall as it is in the editor
    nodes.push(plain.slice(0, -1) + ' ')
    listMarks.replaceChildren(...nodes)
    listMarks.scrollTop = fileViewer.scrollTop
  }

  /**
   * Event handler for typing in main text editor
   * @param {object} event - Input event
   */
  function fileEditHandler (event) {
    // if file was edited
    if (event.target.value !== currentFile.content) {
      // indicate the file is being edited
      if (!currentFile.edited) {
        currentFile.setEdited(true)
        currentFile.element.classList.add('edited')
      }
    } else {
      currentFile.element.classList.remove('edited')
      currentFile.setEdited(false)
    }
  }

  /**
   * Event handler for clicking save file button
   */
  async function saveButtonHandler () {
    if (currentFile && currentFile.edited) {
      await saveFile()
    }
  }

  /**
   * Event handler for deleting a file from the toolbar or context menu
   * @param {object} elementToDelete - Element representing the file to delete
   */
  async function removeHandler (elementToDelete) {
    if (elementToDelete) {
      const selectedFileName = elementToDelete.dataset.file
      const result = await electron.removeHandler(baseDir, selectedFileName, displayName(selectedFileName))

      // invoke returns true if deleted
      if (result) {
        removeNote(selectedFileName)
        elementToDelete.remove()
        labelLookalikes()
      }
    }
  }

  /**
   * Event handler for clicking refresh button
   */
  async function refreshButtonHandler () {
    txtFiles = await gatherNotes()
    await reloadFileList(Array.from(txtFiles.values()))
  }

  /**
   * Event handler for dropping txt and md files into the app to add them as notes
   * @param {object} event - Drop event
   */
  async function dropHandler (event) {
    // let dragged text drop into the editor as usual
    if (!event.dataTransfer.files.length) {
      return
    }

    event.preventDefault()
    const files = [...event.dataTransfer.files].filter(file => /\.(txt|md)$/i.test(file.name))

    // notes can only be added from the main view while no file name is being edited
    if (!fileNameContainer || lockSelection || !files.length) {
      return
    }

    let fileName
    for (const file of files) {
      const imported = await electron.importNote(baseDir, electron.getPathForFile(file))

      // skips anything that can't be a note, such as a folder
      if (imported) {
        fileName = imported
        await addNote(fileName)
      }
    }

    // show the full list and select the last dropped note
    await clearSearch()
    await reloadFileList(Array.from(txtFiles.values()))
    selectFile(fileName)
  }

  /**
   * Event handler for clicking change directory button
   */
  async function baseDirHandler () {
    const result = await electron.directoryPicker()

    if (result.filePaths[0]) {
      await switchFolder(result.filePaths[0])
    }
  }

  /**
   * Switch to a notes folder, adding it to the saved folders
   * @param {string} folder - Path of the notes folder
   */
  async function switchFolder (folder) {
    if (folder === baseDir && fileNameContainer) {
      return
    }

    // spin up a save confirmation if a file is being edited
    if (currentFile && currentFile.edited) {
      const confirmation = await electron.confirmNavigateAway(displayName(currentFile.name))

      if (confirmation.response === 0) { // yes
        if (!await saveFile()) {
          return
        }
      } else if (confirmation.response === 2) { // cancel
        return
      }
    }

    if (!folders.includes(folder)) {
      folders.push(folder)
      electron.storeSet('folders', folders)
    }

    electron.storeSet('baseDir', folder)
    baseDir = folder

    // the new view starts with an empty search
    searchFiles = []
    await initView()
  }

  /**
   * Event handler for clicking copy file name context menu item
   */
  async function copyFileNameHandler () {
    if (rightClickCache) {
      await electron.writeClipboard(rightClickCache.textContent)

      rightClickCache = null
    }
  }

  /**
   * Event handler for clicking rename file context menu item
   */
  function renameFileHandler () {
    // get the element from the cache
    const element = rightClickCache
    const oldName = element.textContent
    const oldFileName = element.dataset.file

    // renaming keeps the note's type, with the extension in lowercase
    const extension = isMarkdown(oldFileName) ? '.md' : '.txt'

    // create an input populated with the current file name and give it focus
    const fileRenameInput = document.createElement('input')
    fileRenameInput.setAttribute('type', 'text')
    fileRenameInput.classList.add('fileNameEdit')
    fileRenameInput.value = oldName
    element.innerHTML = ''
    element.classList.remove('highlight')
    element.appendChild(fileRenameInput)
    fileRenameInput.focus()
    fileRenameInput.select()

    // lock ability to select other files while input is displayed
    lockSelection = true

    // attach some event listeners to the rename input
    fileRenameInput.addEventListener('keydown', renameConfirmHandler)
    fileRenameInput.addEventListener('input', renameValidation)

    // fade out the text of surrounding elements
    fileNameContainer.classList.add('renaming')

    // clicking away will cancel rename
    main.addEventListener('click', clickAwayRename)

    // escape will cancel rename even when the input loses focus
    cancelNameEdit = escapeEdit

    /**
     * Event handler for confirming or canceling file rename
     * @param {object} event - Keydown event
     */
    async function renameConfirmHandler (event) {
      const key = event.key
      const newFileName = event.target.value + extension

      // nothing to do when the name hasn't changed
      if (key === 'Enter' && event.target.value === oldName) {
        escapeEdit()
        return
      }

      if (key === 'Enter' && event.target.checkValidity()) {
        const nowTime = Date.now()

        // the name can match a file that isn't in the list
        renaming = electron.renameHandler(baseDir, oldFileName, newFileName, nowTime)
        if (!await renaming) {
          event.target.setCustomValidity('This name matches another file')
          event.target.reportValidity()
          return
        }

        // update note in the list
        renameNote(oldFileName, newFileName, nowTime)

        // remove the old file element
        element.remove()

        // unlock file selection
        lockSelection = false
        fileNameContainer.classList.remove('renaming')

        // create a new element for this renamed file
        const renamedNote = document.createElement('li')
        renamedNote.className = 'fileName'
        renamedNote.textContent = event.target.value
        renamedNote.dataset.file = newFileName
        renamedNote.toggleAttribute('data-markdown', extension === '.md')

        // insert the renamed note
        if (pinned.has(newFileName)) {
          renamedNote.setAttribute('data-pinned', '')
        }
        placeNote(renamedNote)

        main.removeEventListener('click', clickAwayRename)
        cancelNameEdit = null

        // select the updated note
        renamedNote.click()

        updateLastModified()
      } else if (key === 'Escape') {
        escapeEdit()
      }
    }

    /**
     * Event handler for clicking out of rename operation
     * @param {object} event - Click event
     */
    function clickAwayRename (event) {
      // exit edit mode when clicking out of the input
      if (event.target !== fileRenameInput) {
        escapeEdit()
      }
    }

    /**
     * Event handler for file name validation
     * @param {object} event - Input event
     */
    function renameValidation (event) {
      fileNameValidation(event, extension, oldName)
    }

    /**
     * Cancel file rename in progress
     */
    function escapeEdit () {
      fileRenameInput.remove()
      element.textContent = oldName
      element.classList.toggle('highlight', element === currentFile?.element)
      fileNameContainer.classList.remove('renaming')
      main.removeEventListener('click', clickAwayRename)
      lockSelection = false
      cancelNameEdit = null
    }
  }

  /**
   * Whether a file is a markdown note
   * @param {string} fileName - Name of the file
   * @returns {boolean} - If it has a markdown extension
   */
  function isMarkdown (fileName) {
    return /\.md$/i.test(fileName)
  }

  /**
   * Split a typed note name from its extension, which can be typed to pick the note's type
   * @param {string} value - Typed name
   * @param {string} extension - Extension to use when none is typed
   * @returns {Array} - The name and the extension
   */
  function typedFileName (value, extension) {
    const typed = /\.(txt|md)$/i.exec(value)
    return typed ? [value.slice(0, typed.index), typed[0].toLowerCase()] : [value, extension]
  }

  /**
   * Event handler for file name validation
   * @param {object} event - Key event
   * @param {string} extension - Extension the file will have
   * @param {string} oldName - If renaming a file, the original name is valid
   */
  function fileNameValidation (event, extension = '.txt', oldName) {
    const input = event.target
    const lowerName = input.value.toLowerCase()
    let valid = true

    // a new note's type can be picked by typing its extension
    const [name, fileExtension] = oldName === undefined ? typedFileName(input.value, extension) : [input.value, extension]

    // ensure file name isn't blank
    if (name.trim() === '') {
      input.setCustomValidity('Please enter a file name')
      valid = false
    }

    // ensure name doesn't match another note of the same type, ignoring case because macOS and Windows are awkward about it
    const isOwnName = oldName !== undefined && lowerName === oldName.toLowerCase()

    if (!isOwnName && [...txtFiles.values()].some(note => note.fileName.toLowerCase() === (name + fileExtension).toLowerCase())) {
      input.setCustomValidity('This name matches another file')
      valid = false
    }

    // ensure file name doesn't include invalid character
    if (/[<>:"/\\|?*]/.test(input.value)) {
      input.setCustomValidity('This name includes an invalid character')
      valid = false
    }

    if (valid) {
      input.setCustomValidity('')
    }

    input.reportValidity()
  }

  /**
   * Event handler for various keyboard shortcuts
   * @param {object} event - Keydown event
   */
  async function keyboardShortcutHandler (event) {
    // cancel an open add or rename input when focus has moved off of it
    if (event.key === 'Escape' && cancelNameEdit && !event.target.classList.contains('fileNameEdit')) {
      cancelNameEdit()
      return
    }

    // clearing a search
    if (event.key === 'Escape' && searchInput?.value && !lockSelection) {
      await clearSearch()
    }

    // arrow navigation
    if (currentFile && event.target.tagName !== 'TEXTAREA' && event.target.tagName !== 'INPUT') {
      const element = currentFile.element
      const next = element.nextElementSibling
      const prev = element.previousElementSibling

      if (event.key === 'ArrowDown' && next && next.tagName === 'LI') {
        event.preventDefault()
        next.scrollIntoView({ block: 'nearest' })
        next.click()
      } else if (event.key === 'ArrowUp' && prev && prev.tagName === 'LI') {
        event.preventDefault()
        prev.scrollIntoView({ block: 'nearest' })
        prev.click()
      } else if (event.key === 'ArrowRight') {
        fileViewer.focus()
        fileViewer.setSelectionRange(fileViewer.value.length, fileViewer.value.length)
      }
    }
  }

  /**
   * Event handler for closing out the app
   */
  async function confirmClose () {
    // let a rename finish so the note's pin follows it
    await renaming?.catch(() => {})

    if (currentFile) {
      // exit without intervention when no files are edited and unsaved
      if (!currentFile.edited) {
        await electron.exitApp()
      }

      // tell the main process to spin up a confirmation dialog
      const result = await electron.confirmClose(displayName(currentFile.name))

      if (result.response === 0) { // yes
        if (await saveFile()) {
          await electron.exitApp()
        }
      } else if (result.response === 2) { // cancel
        return false
      } else { // no
        await electron.exitApp()
      }
    } else {
      await electron.exitApp()
    }
  }

  /**
   * Scan the notes directory and return a master list of notes
   * @returns {Map} - Map of notes
   */
  async function gatherNotes () {
    const notesArray = await electron.gatherNotes(baseDir)

    // sort files by modified date
    notesArray.sort(sortNotes)

    // precompute lowercased name and content for fast search
    for (const note of notesArray) {
      note.searchName = note.name.toLowerCase()
      note.searchContent = note.content.toLowerCase()
    }

    return new Map(notesArray.map(n => [n.fileName, n]))
  }

  /**
   * Add a new note to the master notes list
   * @param {string} path - Path to new note file
   */
  async function addNote (fileName) {
    // ensure this is a new note
    if (!txtFiles.has(fileName)) {
      const noteData = await electron.getNoteInfo(baseDir, fileName)

      // precompute lowercased name and content for fast search
      noteData.searchName = noteData.name.toLowerCase()
      noteData.searchContent = noteData.content.toLowerCase()

      // add file to master note list
      txtFiles.set(noteData.fileName, noteData)
    }
  }

  /**
   * Remove a note from the master notes list
   * @param {string} file - Path to note being removed
   */
  function removeNote (fileName) {
    if (txtFiles.has(fileName)) {
      if (currentFile && fileName === currentFile.name) {
        clearSelection()
      }

      txtFiles.delete(fileName)
      searchFiles = searchFiles.filter(note => note.fileName !== fileName)
    }

    if (pinned.delete(fileName)) {
      savePins()
    }
  }

  /**
   * Rename and update modified time of a note in the master list
   * @param {string} oldFile - Name of the file being changed
   * @param {string} newFile - New file name
   * @param {string} time - Time to set modified time to
   */
  function renameNote (oldFile, newFile, time) {
    // look for the old note
    const oldNote = txtFiles.get(oldFile)

    // update note with new name and modified time
    if (oldNote) {
      txtFiles.delete(oldFile)
      oldNote.fileName = newFile
      oldNote.name = newFile.slice(0, newFile.lastIndexOf('.')) // file name without extension
      oldNote.searchName = oldNote.name.toLowerCase()
      oldNote.dateCode = time
      txtFiles.set(newFile, oldNote)
    }

    // carry a pin over to the new name
    if (pinned.delete(oldFile)) {
      pinned.add(newFile)
      savePins()
    }
  }

  /**
   * Pin or unpin a note at the top of the list
   * @param {string} fileName - Name of the note
   */
  async function togglePin (fileName) {
    if (!pinned.delete(fileName)) {
      pinned.add(fileName)
    }

    savePins()
    await reloadFileList(searchInput.value ? searchFiles : Array.from(txtFiles.values()))
  }

  /**
   * Save pins for the current directory to the store
   */
  function savePins () {
    pinnedNotes[baseDir] = [...pinned]
    electron.storeSet('pinnedNotes', pinnedNotes)
  }

  /**
   * Clear search form and files cache
   */
  async function clearSearch () {
    if (searchFiles.length || searchInput.value) {
      searchFiles = []
      searchInput.value = ''
      await reloadFileList(Array.from(txtFiles.values()))
    }
  }

  /**
   * Perform a fresh render of the file list
   * @param {array} notes - List of notes to render
   */
  async function reloadFileList (notes) {
    const model = {}
    let editedFileCache

    if (currentFile && currentFile.edited) {
      editedFileCache = fileViewer.value
    }

    // clear caches
    fileNameContainer.innerHTML = ''
    rightClickCache = null

    // sort notes by pins and last modified
    notes.sort(sortNotes)

    // render template with the list of notes
    model.txtFiles = listModel(notes)
    const newTemplate = await electron.renderTemplate('noteListTemplate', model)
    fileNameContainer.innerHTML = newTemplate

    // get fresh reference to list of files
    fileList = document.querySelectorAll('#fileNames li')

    // handle a refresh while a file is selected
    if (currentFile) {
      // if a file was being edited before a refresh it needs to start out selected
      if (currentFile.edited) {
        for (const file of fileList) {
          if (file.dataset.file === currentFile.name) {
            currentFile.setElement(file)
            currentFile.element.classList.add('highlight')
            currentFile.element.classList.add('edited')
            updateLastModified()
            fileViewer.value = editedFileCache
            showListMarks()
            break
          }
        }
      } else if (!txtFiles.has(currentFile.name)) {
        // the open file was deleted outside the app since the last refresh
        clearSelection()
      } else {
        for (const file of fileList) {
          if (file.dataset.file === currentFile.name) {
            // sync open file with fresh data pulled in by a refresh
            const note = txtFiles.get(currentFile.name)
            currentFile.content = note.content
            currentFile.modifyDate = note.dateCode
            fileViewer.value = currentFile.content
            showListMarks()
            currentFile.setElement(file)
            currentFile.element.classList.add('highlight')
            updateLastModified()
            break
          }
        }
      }

      // the note's text may have changed
      updateFind(true)
    }

    labelLookalikes()
  }

  /**
   * Save changes to file
   * @returns {boolean} - Whether the file was saved
   */
  async function saveFile () {
    const content = fileViewer.value
    const savedDate = await electron.updateNote(baseDir, currentFile.name, content, currentFile.content, displayName(currentFile.name))

    // the save failed or was canceled, so the edits are still unsaved
    if (!savedDate) {
      return false
    }

    // a note deleted outside of the app while being edited is back on the list
    await addNote(currentFile.name)

    // set in memory file content
    currentFile.setContent(content)

    // update last modified date
    currentFile.setModifyDate(savedDate)

    placeNote(currentFile.element)

    // update last modified time in ui
    updateLastModified()

    // remove edited status, unless there was more typing during the save
    currentFile.setEdited(fileViewer.value !== content)
    currentFile.element.classList.toggle('edited', currentFile.edited)
    return true
  }

  /**
   * Move a note to its place in the list after it's saved or renamed
   * @param {object} element - Element representing the note
   */
  function placeNote (element) {
    element.remove()
    const note = txtFiles.get(element.dataset.file)
    const next = [...fileNameContainer.querySelectorAll('li[data-file]')].find(other => {
      const otherNote = txtFiles.get(other.dataset.file)
      return otherNote && sortNotes(note, otherNote) < 0
    })
    fileNameContainer.insertBefore(element, next ?? null)
    labelLookalikes()
  }

  /**
   * Lowercase a file name's extension
   * @param {string} fileName - Name of the file
   * @returns {string} - File name with a lowercase extension
   */
  function lowerExtension (fileName) {
    return fileName.replace(/\.[^.]+$/, extension => extension.toLowerCase())
  }

  /**
   * File name to show the user, which hides the extension's case unless it's needed to tell notes apart
   * @param {string} fileName - Name of the file
   * @returns {string} - File name to show
   */
  function displayName (fileName) {
    return lookalikes.has(fileName) ? fileName : lowerExtension(fileName)
  }

  /**
   * Show the real extension of notes that would otherwise look the same as another
   */
  function labelLookalikes () {
    const groups = Map.groupBy(txtFiles.keys(), lowerExtension)
    lookalikes = new Set([...groups.values()].filter(group => group.length > 1).flat())

    for (const element of fileNameContainer.querySelectorAll('li[data-file]')) {
      const { file } = element.dataset

      // a lowercase extension is what the list already implies
      if (displayName(file) !== lowerExtension(file)) {
        element.dataset.extension = file.slice(file.lastIndexOf('.'))
      } else {
        delete element.dataset.extension
      }
    }

    showTitle()
  }

  /**
   * Show the open note's name in the title bar, or the app name when there isn't one
   */
  function showTitle () {
    const title = currentFile && displayName(currentFile.name)
    noteTitle.textContent = title ?? 'txt-notes'
    electron.updateTitle(title)
  }

  /**
   * Shape notes for the note list template
   * @param {array} notes - List of notes
   * @returns {array} - Names and pin states of the notes
   */
  function listModel (notes) {
    return notes.map(note => ({ name: note.name, fileName: note.fileName, pinned: pinned.has(note.fileName), markdown: isMarkdown(note.fileName) }))
  }

  /**
   * Update last modified field
   */
  function updateLastModified () {
    lastModified.textContent = new Date(currentFile.modifyDate).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })
  }

  /**
   * Size the note list to its chosen width while leaving room for the editor
   */
  function fitColumns () {
    const grid = document.querySelector('#grid')

    // the first run screen has no panes to fit
    if (grid) {
      const width = Math.max(minListWidth, Math.min(listWidth, window.innerWidth - minEditorWidth))
      grid.style['grid-template-columns'] = `${width}px 2px 1fr`
    }
  }

  function elementIsFile (element) {
    if (lockSelection) {
      return false
    }

    if (element.className.includes('fileName')) {
      rightClickCache = element
      return true
    } else {
      rightClickCache = null
      return false
    }
  }

  /**
   * Determine if element is inside the file list by coordinate
   * @param {number} x - X axis coordinate of document
   * @param {number} y - Y axis coordinate of document
   * @returns {boolean} - If element is the file list container
   */
  function elementIsFileList (element) {
    if (element.id === 'txtFileList') {
      return true
    }

    return false
  }

  /**
   * Apply a delay to passed callback function
   * @param {function} callback - Function to delay
   * @param {number} delay - Number of ms to delay callback execution
   */
  function debounce (callback, delay) {
    let timeout
    return (...args) => {
      const context = this
      clearTimeout(timeout)
      timeout = setTimeout(() => callback.apply(context, args), delay)
    }
  }

  /**
   * Array comparison function that sorts notes by pins, then by the chosen sort order
   * @param {object} a - Array indice
   * @param {object} b - Array indice
   * @return {number} - Array sorting index
   */
  function sortNotes (a, b) {
    if (pinned.has(a.fileName) !== pinned.has(b.fileName)) {
      return pinned.has(a.fileName) ? -1 : 1
    }

    const byName = (a, b) => nameOrder.compare(a.name, b.name) || nameOrder.compare(a.fileName, b.fileName)

    switch (sortOrder) {
      case 'modifiedAsc':
        return a.dateCode - b.dateCode
      case 'nameAsc':
        return byName(a, b)
      case 'nameDesc':
        return byName(b, a)
      default:
        return b.dateCode - a.dateCode
    }
  }
})()
