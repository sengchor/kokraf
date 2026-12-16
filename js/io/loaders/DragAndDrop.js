import { Loader } from './Loader.js'

const MODEL_TYPES = ["model/obj", "model/gltf-binary", "model/gltf+json"];
const REJECT_TYPE = /^(image|video|audio|font)\/|^application\/(pdf|zip|x-zip-compressed|msword|vnd\.)/;

export class DragAndDrop {
  constructor(editor) {
    this.editor = editor;
    this.dragDepth = 0;

    this.dropZone = document.getElementById('drop-zone');
    this.dropZone.addEventListener("drop", (e) => this.dropHandler(e));
    this.dropZone.addEventListener("dragover", (e) => this.dragOverHandler(e));

    window.addEventListener("dragenter", (e) => this.windowDragEnterHandler(e));
    window.addEventListener("dragleave", (e) => this.windowDragLeaveHandler(e));
    window.addEventListener("dragover", (e) => this.windowDragOverHandler(e));
    window.addEventListener("drop", (e) => this.windowDropHandler(e));
  }

  hasFiles(e) {
    return e.dataTransfer?.types.includes("Files");
  }

  show() {
    this.dropZone.classList.add("active");
  }

  hide() {
    this.dragDepth = 0;
    this.dropZone.classList.remove("active");
  }

  windowDragEnterHandler(e) {
    if (!this.hasFiles(e)) return;
    this.dragDepth++;
    this.show();
  }

  windowDragLeaveHandler(e) {
    if (!this.hasFiles(e)) return;
    this.dragDepth--;
    if (this.dragDepth <= 0) this.hide();
  }

  windowDropHandler(e) {
    if (!this.hasFiles(e)) return;
    e.preventDefault();
    this.hide();
  }

  dropHandler(e) {
    e.preventDefault();

    const files = [...e.dataTransfer.files];
    const loadable = [".obj", ".glb", ".gltf"];
    const ext = (f) => f.name.split('.').pop().toLowerCase();

    const modelFiles = files.filter((f) => loadable.includes(`.${ext(f)}`));
    const unsupported = files.filter(
      (f) => !loadable.includes(`.${ext(f)}`) && ext(f) !== 'bin'
    );

    if (modelFiles.length === 0) {
      const names = files.map((f) => f.name).join(', ');
      alert(`Unsupported file format: ${names}. Supported formats: ${loadable.join(', ')}`);
      return;
    }

    if (unsupported.length > 0) {
      alert(`Skipped unsupported files: ${unsupported.map((f) => f.name).join(', ')}`);
    }

    const loader = new Loader(this.editor);
    for (const file of modelFiles) {
      loader.load(file, files.filter((f) => f !== file));
    }
  }

  dragOverHandler(e) {
    if (!this.hasFiles(e)) return;
    e.preventDefault();

    const items = [...e.dataTransfer.items];
    e.dataTransfer.dropEffect = items.some((item) => this.mightBeModel(item))
      ? "copy"
      : "none";
  }

  windowDragOverHandler(e) {
    const fileItems = [...e.dataTransfer.items].filter(
      (item) => item.kind === "file",
    );
    if (fileItems.length > 0) {
      e.preventDefault();
      if (!this.dropZone.contains(e.target)) {
        e.dataTransfer.dropEffect = "none";
      }
    }
  }

  mightBeModel(item) {
    if (item.kind !== "file") return false;
    if (item.type === "" || MODEL_TYPES.includes(item.type)) return true;
    return !REJECT_TYPE.test(item.type);
  }
}