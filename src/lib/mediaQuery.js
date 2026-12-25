export const onMediaChange = (mediaQuery, onChange) => {
  mediaQuery.addEventListener("change", onChange);
  return () => mediaQuery.removeEventListener("change", onChange);
};
