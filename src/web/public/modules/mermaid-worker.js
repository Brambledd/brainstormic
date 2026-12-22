// Browser bundle from mermaid@13.0.0, dist/mermaid.min.js.
importScripts('../vendor/mermaid/mermaid.min.js');
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true });

self.onmessage = async ({ data: source }) => {
  try {
    const { svg, width } = await mermaid.render('diagram', source);
    self.postMessage({ svg, width });
  } catch {
    self.postMessage(null);
  }
};
