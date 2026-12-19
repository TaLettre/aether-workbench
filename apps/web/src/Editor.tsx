import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js'
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import { useEffect, useRef } from 'react'
import { useStore } from './store'
Object.assign(self, { MonacoEnvironment: { getWorker: () => new Worker() } })
export default function Editor({
  value,
  onChange,
  language,
  controls,
}: {
  value: string
  onChange: (s: string) => void
  language: string
  controls?: {
    run: (sql: string) => void
    words: string[]
    readonly?: boolean
    error: string
    selection: React.MutableRefObject<() => string>
  }
}) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useRef(controls)
  latest.current = controls
  const instance = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const dark = useStore((s) => s.dark)
  useEffect(() => {
    const editor = monaco.editor.create(ref.current!, {
      value,
      language,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 14,
      lineHeight: 23,
      lineNumbersMinChars: 3,
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      padding: { top: 12 },
      theme: dark ? 'vs-dark' : 'vs',
    })
    instance.current = editor
    const extra: monaco.IDisposable[] = []
    if (controls) {
      controls.selection.current = () =>
        editor.getModel()!.getValueInRange(editor.getSelection()!).trim()
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () =>
        latest.current?.run(controls.selection.current() || editor.getValue()),
      )
      extra.push(
        monaco.languages.registerCompletionItemProvider('sql', {
          provideCompletionItems(model, position) {
            const word = model.getWordUntilPosition(position)
            const range = new monaco.Range(
              position.lineNumber,
              word.startColumn,
              position.lineNumber,
              word.endColumn,
            )
            return {
              suggestions: [
                ...new Set([
                  ...(latest.current?.words ?? []),
                  'SELECT',
                  'FROM',
                  'WHERE',
                  'GROUP BY',
                  'ORDER BY',
                  'LIMIT',
                  ...(latest.current?.readonly
                    ? []
                    : ['UPDATE', 'INSERT INTO', 'DELETE FROM', 'CREATE TABLE']),
                  'LEFT JOIN',
                  'SUM',
                  'COUNT',
                  'OVER',
                  'PARTITION BY',
                ]),
              ].map((label) => ({
                label,
                range,
                kind: monaco.languages.CompletionItemKind.Field,
                insertText: label,
              })),
            }
          },
        }),
      )
    }
    const sub = editor.onDidChangeModelContent(() => onChange(editor.getValue()))
    return () => {
      sub.dispose()
      extra.forEach((d) => d.dispose())
      instance.current = null
      editor.dispose()
    }
  }, [language])
  useEffect(() => {
    const editor = instance.current
    if (!editor) return
    if (editor.getValue() !== value)
      editor.executeEdits('replace', [{ range: editor.getModel()!.getFullModelRange(), text: value }])
    const err = controls?.error
    const line = Number(err?.match(/(?:LINE |Line )(\d+)/i)?.[1] ?? 1)
    monaco.editor.setModelMarkers(
      editor.getModel()!,
      'query',
      err
        ? [
            {
              message: err,
              startLineNumber: line,
              startColumn: 1,
              endLineNumber: line,
              endColumn: editor
                .getModel()!
                .getLineMaxColumn(Math.min(line, editor.getModel()!.getLineCount())),
              severity: monaco.MarkerSeverity.Error,
            },
          ]
        : [],
    )
  }, [value, controls?.error])
  useEffect(() => monaco.editor.setTheme(dark ? 'vs-dark' : 'vs'), [dark])
  return <div className="editor" ref={ref} />
}
