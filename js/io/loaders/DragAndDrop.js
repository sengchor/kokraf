import { Loader } from './Loader.js'
import { AddObjectCommand } from '../../commands/AddObjectCommand.js';

const MODEL_TYPES = ["model/obj", "model/gltf-binary", "model/gltf+json"];
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp"];

export class DragAndDrop {
  constructor(editor) {
    this.editor = editor;
    this.objectFactory = editor.objectFactory;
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

  async dropHandler(e) {
    e.preventDefault();

    const files = [...e.dataTransfer.files];
    const imageType = e.target.closest('[data-image]')?.dataset.image ?? 'default';

    const loadableModel = [".obj", ".glb", ".gltf"];
    const loadableImage = [".png", ".jpg", ".jpeg", ".webp"];
    const allLoadable = [...loadableModel, ...loadableImage];
    const ext = (f) => f.name.split('.').pop().toLowerCase();

    const modelFiles = files.filter((f) => loadableModel.includes(`.${ext(f)}`));
    const imageFiles = files.filter((f) => loadableImage.includes(`.${ext(f)}`));
    const unsupported = files.filter(
      (f) => !allLoadable.includes(`.${ext(f)}`) && ext(f) !== 'bin'
    );
    
    if (modelFiles.length === 0 && imageFiles.length === 0) {
      const names = files.map((f) => f.name).join(', ');
      alert(`Unsupported file format: ${names}. Supported formats: ${allLoadable.join(', ')}`);
      return;
    }

    if (unsupported.length > 0) {
      alert(`Skipped unsupported files: ${unsupported.map((f) => f.name).join(', ')}`);
    }

    const loader = new Loader(this.editor);
    for (const file of modelFiles) {
      loader.load(file, files.filter((f) => f !== file));
    }

    for (const file of imageFiles) {
      try {
        const imageRef = await this.objectFactory.createImageRef(imageType, file);
        this.editor.execute(new AddObjectCommand(this.editor, imageRef));
      } catch (err) {
        console.error(err);
        alert(`Failed to load image: ${file.name}`);
      }
    }
  }

  dragOverHandler(e) {
    if (!this.hasFiles(e)) return;
    e.preventDefault();

    const items = [...e.dataTransfer.items];
    e.dataTransfer.dropEffect = items.some((item) => this.mightBeSupportedFile(item))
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

  mightBeSupportedFile(item) {
    if (item.kind !== "file") return false;
    if (item.type === "") return true;

    return MODEL_TYPES.includes(item.type) ||
          IMAGE_TYPES.includes(item.type);
  }
}