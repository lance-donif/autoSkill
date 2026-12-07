import { Component, h } from '../vendor/preact-10.29.1.js';
import { iconShape, replace } from './core.js';

export function Glyph({ name, className }) {
  const { attributes, path } = iconShape(name, className);
  return h('svg', attributes, h('path', { d: path }));
}

export class NativeRegion extends Component {
  mount = (host) => {
    this.host = host;
    if (host) this.draw();
  };

  componentDidUpdate(previous) {
    if (previous.version !== this.props.version) this.draw();
  }

  draw() { replace(this.host, this.props.build()); }

  render({ tag = 'div', build: _build, version: _version, ...attributes }) {
    return h(tag, { ...attributes, ref: this.mount });
  }
}
