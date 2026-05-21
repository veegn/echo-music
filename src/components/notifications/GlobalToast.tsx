import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useStore } from '../../store';

export default function GlobalToast() {
    const { toast, clearToast } = useStore();

    return (
        <AnimatePresence>
            {toast && (
                <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[100] pointer-events-none">
                    <motion.div
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95 }}
                        className={`px-6 py-3.5 rounded-[12px] shadow-lg flex items-center gap-4 ${
                            toast.type === 'error' ? 'bg-md-error-container text-md-on-error-container' : 
                            toast.type === 'success' ? 'bg-md-primary-container text-md-on-primary-container' : 
                            'bg-md-surface-container-highest text-md-on-surface'
                        }`}
                    >
                        <span className="text-[14px] font-medium tracking-wide">{toast.message}</span>
                        <button onClick={clearToast} className="p-1 hover:bg-black/10 rounded-full transition-colors pointer-events-auto text-[13px] font-bold uppercase tracking-wider opacity-80 hover:opacity-100">
                            关闭
                        </button>
                    </motion.div>
                </div>
            )}
        </AnimatePresence>
    );
}
