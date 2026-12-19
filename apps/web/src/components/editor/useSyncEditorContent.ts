"use client";

import { useEffect } from "react";
import type { Editor } from "@tiptap/react";

/**
 * Synchronizes an external HTML content prop into a mounted Tiptap v3 editor
 * without emitting an update event or clobbering active typing/selection.
 */
export function useSyncEditorContent(editor: Editor | null, content: string): void {
  useEffect(() => {
    if (!editor) return;
    if (content === "" && editor.isEmpty) return;
    if (editor.getHTML() === content) return;
    editor.commands.setContent(content, { emitUpdate: false });
  }, [editor, content]);
}
