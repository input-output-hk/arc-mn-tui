import React, {useState, useEffect, useRef} from 'react';
import {Box, Text, useInput, useStdout} from 'ink';
import TextInput from 'ink-text-input';
import {logger}  from '../logger.js';
import type {LogEntry} from '../logger.js';

type Mode = 'view' | 'rename';

// Rows consumed by everything on screen except the log entries:
//   App chrome (title 3 + nav 3 + paddingY×2 + footer 1 + source 1
//               + app paddingBottom 2 + height offset 1)            = 13
//   Logs header row (title + path)                                   =  1
//   gap                                                              =  1
//   Hotkeys / rename-input row                                       =  1
//   gap                                                              =  1
//   Message row (worst case: message shown + its gap)                =  2
//   Log box: border top + ↑ indicator + ↓ indicator + border bottom  =  4
//                                                                    ───
//                                                                     23
const LOGS_OVERHEAD_ROWS = 23;

function entryColor(level: LogEntry['level']): string | undefined {
  if (level === 'ERROR') return 'red';
  if (level === 'WARN')  return 'yellow';
  return undefined;
}

function formatEntry(e: LogEntry): string {
  const time   = e.ts ? e.ts.slice(11, 19) : '        ';
  const lvl    = e.level ? e.level.padEnd(5) : 'INFO ';
  const body   = e.cause && e.cause !== e.msg ? `${e.msg}: ${e.cause}` : e.msg;
  const detail = e.detail ? ` | ${e.detail}` : '';
  return `${time} [${lvl}] ${body}${detail}`;
}

export default function Logs() {
  const {stdout}                  = useStdout();
  const [mode,    setMode]        = useState<Mode>('view');
  const [allLines, setAllLines]   = useState<LogEntry[]>([]);
  const [logOffset, setLogOffset] = useState(0);
  const [draft,   setDraft]       = useState(logger.getPath());
  const [message, setMessage]     = useState('');
  const seenCountRef              = useRef(-1);

  const maxVisible = Math.max(3, stdout.rows - LOGS_OVERHEAD_ROWS);

  // Load on mount / return to view mode.
  useEffect(() => {
    if (mode !== 'view') return;
    seenCountRef.current = logger.lineCount;
    setAllLines(logger.tail(200));
  }, [mode]);

  // Scroll to bottom whenever allLines is refreshed (new data loaded).
  useEffect(() => {
    setLogOffset(Math.max(0, allLines.length - maxVisible));
  }, [allLines]); // eslint-disable-line react-hooks/exhaustive-deps

  // Clamp offset on terminal resize without auto-scrolling to bottom.
  useEffect(() => {
    setLogOffset(o => Math.min(o, Math.max(0, allLines.length - maxVisible)));
  }, [maxVisible]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll every 2 s but only re-render when new entries have appeared.
  useEffect(() => {
    if (mode !== 'view') return;
    const id = setInterval(() => {
      if (logger.lineCount !== seenCountRef.current) {
        seenCountRef.current = logger.lineCount;
        setAllLines(logger.tail(200));
      }
    }, 2_000);
    return () => clearInterval(id);
  }, [mode]);

  const canScrollUp   = logOffset > 0;
  const canScrollDown = logOffset + maxVisible < allLines.length;
  const visibleLines  = allLines.slice(logOffset, logOffset + maxVisible);

  useInput((input, key) => {
    if (mode !== 'view') return;
    if (key.upArrow)   setLogOffset(o => Math.max(0, o - 1));
    if (key.downArrow) setLogOffset(o =>
      Math.min(Math.max(0, allLines.length - maxVisible), o + 1));
    if (input === 'r') { setDraft(logger.getPath()); setMode('rename'); }
    if (input === 'c') {
      logger.clear();
      seenCountRef.current = 0;
      setAllLines([]);
      setMessage('Log cleared.');
      setTimeout(() => setMessage(''), 2_000);
    }
  });

  function commitRename(value: string) {
    const trimmed = value.trim();
    if (trimmed) {
      logger.setPath(trimmed);
      setMessage(`Log path set to "${trimmed}".`);
      setTimeout(() => setMessage(''), 3_000);
    }
    setMode('view');
  }

  return (
    <Box flexDirection="column" gap={1}>

      <Box gap={2}>
        <Text bold color="cyan">Logs</Text>
        <Text dimColor>{logger.getPath()}</Text>
        {allLines.length > maxVisible && (
          <Text dimColor>
            {logOffset + 1}–{Math.min(logOffset + maxVisible, allLines.length)} of {allLines.length}
            {'  '}{canScrollUp ? '↑' : ' '}{canScrollDown ? '↓' : ' '}
          </Text>
        )}
      </Box>

      {mode === 'rename' ? (
        <Box gap={1}>
          <Text>New path: </Text>
          <TextInput
            value={draft ?? ''}
            onChange={setDraft}
            onSubmit={commitRename}
          />
        </Box>
      ) : (
        <Text dimColor>[r] rename log file  [c] clear log  [↑↓] scroll</Text>
      )}

      {message && <Text color="green">{message}</Text>}

      <Box flexDirection="column" borderStyle="single" paddingX={1}>
        {allLines.length === 0
          ? <Text dimColor>(log is empty)</Text>
          : (
            <>
              {canScrollUp   && <Text dimColor>↑ {logOffset} more above</Text>}
              {visibleLines.map((entry, i) => (
                <Text key={logOffset + i} color={entryColor(entry.level)} wrap="truncate">
                  {formatEntry(entry)}
                </Text>
              ))}
              {canScrollDown && (
                <Text dimColor>↓ {allLines.length - logOffset - maxVisible} more below</Text>
              )}
            </>
          )
        }
      </Box>

    </Box>
  );
}
