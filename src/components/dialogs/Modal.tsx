import React from 'react';
import { motion } from 'framer-motion';

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    children: React.ReactNode;
    width?: string;
    zIndex?: string;
}

const Modal: React.FC<ModalProps> = ({ isOpen, children, width = 'max-w-md', zIndex = 'z-50' }) => {
    if (!isOpen) return null;

    return (
        <div className={`fixed inset-0 bg-black/70 backdrop-blur-md flex items-center justify-center ${zIndex} p-4 pt-[calc(1rem_+_env(safe-area-inset-top))] pb-[calc(1rem_+_env(safe-area-inset-bottom))]`}>
            <motion.div
                initial={{ opacity: 0, scale: 0.9, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ type: 'spring', damping: 25, stiffness: 220 }}
                className={`bg-md-surface-container-high/80 backdrop-blur-2xl border border-white/10 rounded-[32px] p-6 w-full ${width} max-h-[calc(100dvh_-_2rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] overflow-y-auto shadow-[0_24px_60px_-15px_rgba(0,0,0,0.8)] relative text-md-on-surface`}
            >
                {children}
            </motion.div>
        </div>
    );
};

export default Modal;
