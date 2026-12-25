"use client";

import React from "react";
import { AnimatePresence, motion } from "framer-motion";
import SiteDialogFrame from "./SiteDialogFrame";

const overlayVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: 0.3, ease: "easeOut" },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.2, ease: "easeIn" },
  },
};

const panelVariants = {
  hidden: { opacity: 0, y: 6 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.16, ease: "easeOut" },
  },
  exit: {
    opacity: 0,
    y: 6,
    transition: { duration: 0.12, ease: "easeIn" },
  },
};

const animatePresence = (content) => <AnimatePresence>{content}</AnimatePresence>;

export default function SiteDialog(props) {
  return (
    <SiteDialogFrame
      {...props}
      overlay={motion.div}
      overlayProps={{ animate: "visible", exit: "exit", initial: "hidden", variants: overlayVariants }}
      panel={motion.div}
      panelProps={{
        animate: "visible",
        exit: "exit",
        initial: "hidden",
        variants: panelVariants,
      }}
      presence={animatePresence}
    />
  );
}
