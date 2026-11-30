import { X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { LxcContainer } from '../types/lxc.ts';

interface ExpandDiskModalProps {
  container: LxcContainer | null;
  isSubmitting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSubmit: (name: string, newSizeGb: number) => Promise<void>;
}

function extractGb(diskQuota: string): number {
  const match = diskQuota.trim().toUpperCase().match(/^(\d{1,4})\s*(G|GB)$/);
  return match ? Number(match[1]) : 8;
}

export function ExpandDiskModal({
  container,
  isSubmitting,
  errorMessage,
  onClose,
  onSubmit,
}: ExpandDiskModalProps) {
  const currentGb = container ? extractGb(container.diskQuota) : 8;
  const [newSizeGb, setNewSizeGb] = useState<string>(String(currentGb + 8));

  useEffect(() => {
    if (container) {
      const baseGb = extractGb(container.diskQuota);
      setNewSizeGb(String(Math.min(500, baseGb + 8)));
    }
  }, [container]);

  if (!container) return null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    await onSubmit(container.name, Number(newSizeGb));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="expand-disk-title"
    >
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2
            id="expand-disk-title"
            className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
          >
            Expandir disco de {container.name}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {errorMessage && (
            <div className="px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
              {errorMessage}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 p-3.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg text-xs">
            <div>
              <span className="text-slate-500 dark:text-slate-400">Tamanho atual</span>
              <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                {container.diskQuota}
              </div>
            </div>
            <div>
              <span className="text-slate-500 dark:text-slate-400">Filesystem / Backend</span>
              <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                {container.filesystem} ({container.backingStore})
              </div>
            </div>
          </div>

          <div>
            <label
              htmlFor="expand-new-size"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Novo tamanho total do disco (GB)
            </label>
            <div className="flex items-center gap-2">
              <input
                id="expand-new-size"
                type="number"
                required
                min={currentGb + 1}
                max={500}
                value={newSizeGb}
                onChange={(e) => setNewSizeGb(e.target.value)}
                className="flex-1 px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <span className="text-xs font-mono text-slate-500 dark:text-slate-400">GB</span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              {container.state === 'RUNNING'
                ? 'O contêiner está em execução e será parado brevemente para redimensionar o filesystem com segurança e reiniciado ao final.'
                : 'O redimensionamento expande o arquivo rootdev e ajusta o sistema de arquivos automaticamente.'}
            </p>
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              {isSubmitting ? 'Expandindo...' : 'Expandir disco'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
