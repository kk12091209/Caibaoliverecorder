// This optional adapter keeps the website independent of the viewer's DOM,
// image buffers and route stack. The offline document mounts with no host.
const fitnessHost = {
  readHash() {
    return parent.location.hash
  },
  connect({ back, canSwipe, depth }) {
    window.caibaoBack = back
    window.caibaoCanSwipe = canSwipe
    window.caibaoDepth = depth
  },
  changed() {
    window.frameElement?.dispatchEvent(new Event('caibao-stack'))
  },
}
