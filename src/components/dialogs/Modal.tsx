import React from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    children: React.ReactNode;
    width?: string;
    zIndex?: string;
}

const Modal: React.FC<ModalProps> = ({ isOpen, children, width = 'max-w-md', zIndex = 'z-[80]' }) => {
    if (!isOpen || typeof document === 'undefined') return null;

    return createPortal(
        <div className={`fixed inset-0 bg-black/75 backdrop-blur-md flex items-center justify-center ${zIndex} p-3.5 sm:p-4 pt-[max(0.875rem,env(safe-area-inset-top))] pb-[max(0.875rem,env(safe-area-inset-bottom))]`}>
            <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.16 }}
                className={`bg-md-surface-container-low border border-white/[0.08] rounded-2xl p-4 sm:p-6 w-full ${width} max-h-[calc(100dvh_-_2rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] overflow-y-auto shadow-2xl relative text-md-on-surface`}
            >
                {children}
            </motion.div>
        </div>,
        document.body
    );
};

export default Modal;
