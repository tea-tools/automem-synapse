// Map cwd / prompt to a project tag using the configured projectDetection map.
export function detectProject(cwd, prompt, config) {
  const map = config?.projectDetection || {};
  const tagsIn = (text) => Object.entries(map).filter(([needle]) => String(text || "").toLowerCase().includes(needle.toLowerCase())).map(([, tag]) => tag);
  const tags = [...tagsIn(cwd), ...tagsIn(prompt)]; // the folder outranks a word in the prompt
  // A project with recall switched off always wins, so naming another project can't send its prompt.
  const tag = tags.find((t) => config.projectOverrides?.[t]?.enabled === false) ?? tags[0] ?? "";
  return { projectTag: tag, projectLabel: tag };
}
