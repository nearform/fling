// Vite imports a file's text with ?raw: the browser tests load the published fixtures this way.
declare module '*?raw' {
  const text: string
  export default text
}
