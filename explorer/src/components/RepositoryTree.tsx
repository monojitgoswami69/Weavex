import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode, Folder, FolderOpen, Search, X } from 'lucide-react';
import { GROUP_COLORS, groupForNode } from '../palette';
import type { WeavexNode, ThemeMode } from '../types';
import type { EdgeRiskTier } from '../impactRisk';

interface FileEntry {
  name: string;
  path: string;
  fileNode: WeavexNode | null;
  symbols: WeavexNode[];
}

interface TreeFolder {
  name: string;
  path: string;
  folders: Map<string, TreeFolder>;
  files: Map<string, FileEntry>;
  fileCount: number;
}

interface RepositoryTreeProps {
  nodes: WeavexNode[];
  selectedId: string | null;
  theme: ThemeMode;
  fileRisk?: Map<string, EdgeRiskTier>;
  onSelectNode: (id: string | null) => void;
}

function makeFolder(name: string, path: string): TreeFolder {
  return { name, path, folders: new Map(), files: new Map(), fileCount: 0 };
}

function buildFileTree(nodes: WeavexNode[]): { root: TreeFolder; nodeFileMap: Map<string, string>; totalFiles: number } {
  const root = makeFolder('', '');
  const grouped = new Map<string, { fileNode: WeavexNode | null; symbols: WeavexNode[] }>();
  const nodeFileMap = new Map<string, string>();

  for (const n of nodes) {
    if (!n.file || n.type === 'directory' || n.file.endsWith('/')) continue;
    const cleanFile = n.file.replace(/^\.\//, '');
    if (!cleanFile) continue;
    nodeFileMap.set(n.id, cleanFile);
    let rec = grouped.get(cleanFile);
    if (!rec) {
      rec = { fileNode: null, symbols: [] };
      grouped.set(cleanFile, rec);
    }
    if (n.type === 'file') {
      rec.fileNode = n;
    } else {
      rec.symbols.push(n);
    }
  }

  for (const [filePath, rec] of grouped.entries()) {
    rec.symbols.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.name.localeCompare(b.name));
    const parts = filePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) continue;

    let current = root;
    current.fileCount += 1;
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      let child = current.folders.get(part);
      if (!child) {
        child = makeFolder(part, accum);
        current.folders.set(part, child);
      }
      child.fileCount += 1;
      current = child;
    }

    current.files.set(filename, {
      name: filename,
      path: filePath,
      fileNode: rec.fileNode,
      symbols: rec.symbols,
    });
  }

  return { root, nodeFileMap, totalFiles: grouped.size };
}

function collectAncestorPaths(filePath: string): string[] {
  const parts = filePath.split('/').filter(Boolean);
  parts.pop(); // drop filename
  const out: string[] = [];
  let accum = '';
  for (const part of parts) {
    accum = accum ? `${accum}/${part}` : part;
    out.push(accum);
  }
  return out;
}

function folderMatchesFilter(folder: TreeFolder, q: string): boolean {
  if (!q) return true;
  if (folder.name.toLowerCase().includes(q)) return true;
  for (const f of folder.files.values()) {
    if (f.path.toLowerCase().includes(q) || f.symbols.some((s) => s.name.toLowerCase().includes(q))) return true;
  }
  for (const sub of folder.folders.values()) {
    if (folderMatchesFilter(sub, q)) return true;
  }
  return false;
}

function fileMatchesFilter(entry: FileEntry, q: string): boolean {
  if (!q) return true;
  return entry.path.toLowerCase().includes(q) || entry.symbols.some((s) => s.name.toLowerCase().includes(q));
}

function riskColor(risk: EdgeRiskTier | undefined): string | null {
  if (risk === 'breaking') return 'var(--danger)';
  if (risk === 'uncertain') return 'var(--warning)';
  if (risk === 'safe') return 'var(--success)';
  return null;
}

interface BranchProps {
  folder: TreeFolder;
  depth: number;
  expandedFolders: Set<string>;
  expandedFiles: Set<string>;
  selectedId: string | null;
  theme: ThemeMode;
  filterQuery: string;
  fileRisk?: Map<string, EdgeRiskTier>;
  onToggleFolder: (folderPath: string) => void;
  onToggleFileExpand: (filePath: string) => void;
  onSelectNode: (id: string | null) => void;
}

function FolderBranch({
  folder,
  depth,
  expandedFolders,
  expandedFiles,
  selectedId,
  theme,
  filterQuery,
  fileRisk,
  onToggleFolder,
  onToggleFileExpand,
  onSelectNode,
}: BranchProps) {
  const subFolders = useMemo(
    () =>
      [...folder.folders.values()]
        .filter((f) => folderMatchesFilter(f, filterQuery))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [folder, filterQuery],
  );
  const files = useMemo(
    () =>
      [...folder.files.values()]
        .filter((f) => fileMatchesFilter(f, filterQuery))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [folder, filterQuery],
  );

  return (
    <div className="tree-branch">
      {subFolders.map((sub) => {
        const isOpen = filterQuery ? true : expandedFolders.has(sub.path);
        return (
          <div key={sub.path}>
            <button
              type="button"
              className="tree-row tree-folder"
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              onClick={() => onToggleFolder(sub.path)}
              aria-expanded={isOpen}
            >
              <span className="tree-chevron">
                {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
              {isOpen ? <FolderOpen size={13} className="tree-icon" /> : <Folder size={13} className="tree-icon" />}
              <span className="tree-label">{sub.name}</span>
              <span className="tree-count">{sub.fileCount}</span>
            </button>
            {isOpen && (
              <FolderBranch
                folder={sub}
                depth={depth + 1}
                expandedFolders={expandedFolders}
                expandedFiles={expandedFiles}
                selectedId={selectedId}
                theme={theme}
                filterQuery={filterQuery}
                fileRisk={fileRisk}
                onToggleFolder={onToggleFolder}
                onToggleFileExpand={onToggleFileExpand}
                onSelectNode={onSelectNode}
              />
            )}
          </div>
        );
      })}

      {files.map((entry) => {
        const hasSymbols = entry.symbols.length > 0;
        const symbolSelected = entry.symbols.some((s) => s.id === selectedId);
        const fileSelected = entry.fileNode?.id === selectedId;
        const isOpen = expandedFiles.has(entry.path) || (filterQuery ? entry.symbols.some((s) => s.name.toLowerCase().includes(filterQuery)) : false);
        const targetId = entry.fileNode?.id ?? entry.symbols[0]?.id ?? null;
        const dotCol = riskColor(fileRisk?.get(entry.path));

        return (
          <div key={entry.path}>
            <div
              className={`tree-row tree-file ${fileSelected ? 'selected' : symbolSelected ? 'child-selected' : ''}`}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
            >
              <button
                type="button"
                className="tree-expand-btn"
                aria-label={isOpen ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
                aria-expanded={hasSymbols ? isOpen : undefined}
                disabled={!hasSymbols}
                onClick={(e) => {
                  e.stopPropagation();
                  if (hasSymbols) onToggleFileExpand(entry.path);
                }}
              >
                {hasSymbols ? (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : <span style={{ width: 12 }} />}
              </button>
              <button
                type="button"
                className="tree-select-btn"
                onClick={() => {
                  const isActiveOrOpen = expandedFiles.has(entry.path) || fileSelected || symbolSelected;
                  if (isActiveOrOpen) {
                    if (expandedFiles.has(entry.path)) onToggleFileExpand(entry.path);
                    if (fileSelected || symbolSelected) onSelectNode(null);
                  } else {
                    if (targetId) onSelectNode(targetId);
                    if (hasSymbols && !expandedFiles.has(entry.path)) onToggleFileExpand(entry.path);
                  }
                }}
                title={entry.path}
              >
                <FileCode size={13} className="tree-icon" />
                <span className="tree-label">{entry.name}</span>
                {dotCol && <span className="dot" style={{ background: dotCol }} />}
                {hasSymbols && <span className="tree-count">{entry.symbols.length}</span>}
              </button>
            </div>

            {isOpen && hasSymbols && (
              <div className="tree-symbols" style={{ paddingLeft: `${24 + depth * 12}px` }}>
                {entry.symbols
                  .filter((sym) => !filterQuery || entry.path.toLowerCase().includes(filterQuery) || sym.name.toLowerCase().includes(filterQuery))
                  .map((sym) => {
                    const symSel = sym.id === selectedId;
                    const symColor = GROUP_COLORS[groupForNode(sym)]?.[theme] ?? 'var(--accent)';
                    return (
                      <button
                        key={sym.id}
                        type="button"
                        className={`tree-symbol-row ${symSel ? 'selected' : ''}`}
                        onClick={() => onSelectNode(symSel ? null : sym.id)}
                        title={`${sym.type}: ${sym.name}${sym.line ? ` (L${sym.line})` : ''}`}
                      >
                        <span className="dot" style={{ background: symColor }} />
                        <span className="tree-label">{sym.name}</span>
                        <span className="tree-sym-meta">
                          {sym.type}{sym.line ? `:${sym.line}` : ''}
                        </span>
                      </button>
                    );
                  })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function RepositoryTree({ nodes, selectedId, theme, fileRisk, onSelectNode }: RepositoryTreeProps) {
  const { root, nodeFileMap, totalFiles } = useMemo(() => buildFileTree(nodes), [nodes]);
  const [filterText, setFilterText] = useState('');
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());

  // Expand first top-level folder when tree first populates if few folders exist
  useEffect(() => {
    setExpandedFolders((prev) => {
      if (prev.size > 0) return prev;
      const topKeys = [...root.folders.values()];
      if (topKeys.length === 1) return new Set([topKeys[0].path]);
      return prev;
    });
  }, [root]);

  // Synchronize tree expansion cleanly when a node or file is selected from the graph/inspector
  useEffect(() => {
    if (!selectedId) return;
    const filePath = nodeFileMap.get(selectedId);
    if (!filePath) return;
    const ancestors = collectAncestorPaths(filePath);
    if (ancestors.length > 0) {
      setExpandedFolders((prev) => {
        const missing = ancestors.some((a) => !prev.has(a));
        if (!missing) return prev;
        const next = new Set(prev);
        for (const a of ancestors) next.add(a);
        return next;
      });
    }
    const selectedNode = nodes.find((n) => n.id === selectedId);
    if (selectedNode && selectedNode.type !== 'file') {
      setExpandedFiles((prev) => {
        if (prev.has(filePath)) return prev;
        const next = new Set(prev);
        next.add(filePath);
        return next;
      });
    }
  }, [selectedId, nodeFileMap, nodes]);

  const toggleFolder = (folderPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  const toggleFileExpand = (filePath: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const q = filterText.trim().toLowerCase();

  return (
    <div className="repo-tree">
      <div className="tree-search">
        <Search size={12} />
        <input
          type="text"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder={`Filter ${totalFiles} files or symbols…`}
          aria-label="Filter repository files"
        />
        {filterText && (
          <button type="button" className="icon-btn" style={{ padding: 1 }} onClick={() => setFilterText('')} aria-label="Clear file filter">
            <X size={11} />
          </button>
        )}
      </div>

      <div className="tree-scroll" role="tree" aria-label="Repository files">
        <FolderBranch
          folder={root}
          depth={0}
          expandedFolders={expandedFolders}
          expandedFiles={expandedFiles}
          selectedId={selectedId}
          theme={theme}
          filterQuery={q}
          fileRisk={fileRisk}
          onToggleFolder={toggleFolder}
          onToggleFileExpand={toggleFileExpand}
          onSelectNode={onSelectNode}
        />
      </div>
    </div>
  );
}
