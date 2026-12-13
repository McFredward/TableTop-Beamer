# Nemesis Board Vision & Contributing Photos

This guide is completely optional — you do **not** need to train anything to use
the Nemesis board camera (the TT-Beamer launcher downloads the ready-to-use
recognition model automatically).

Because all current real training photos come from a single setup (one table,
camera angle, projector, and lighting), contributing a handful of photos from
your own Nemesis or Nemesis: Lockdown table is the single best way to improve
piece recognition for everyone.

[Dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision) ·
[Current 24-class list (`config/camera-models.json`)](../config/camera-models.json)

## Contents

- [Submit labeled camera scenes](#submit-labeled-camera-scenes)
  - [Get help from an AI coding agent](#get-help-from-an-ai-coding-agent)
- [Advanced: fine-tune EdgeCrafter ECDet-M](#advanced-fine-tune-edgecrafter-ecdet-m)

---

## Submit labeled camera scenes

### What you need

- Either side of the original **Nemesis** or **Nemesis: Lockdown** board.
- A camera that sees the entire board from your usual play angle.
- A free labeling tool that exports **COCO** format (a standard JSON file that
  lists each photo and the rectangles — "bounding boxes" — drawn around each
  piece, e.g. [CVAT](https://www.cvat.ai/)).
- A free [Hugging Face](https://huggingface.co/) account to upload a pull
  request.

Even 5–10 distinct board setups from a different table or lighting condition
already help noticeably. Check
[`config/camera-models.json`](../config/camera-models.json) for the current 24
supported piece classes (original Nemesis pieces, Lockdown power/alert/self-destruct
markers, and red `damage-cube` tokens).

### Step by step

1. **Take varied photos.** Mix bright and dim room lighting, with and without
   projected effects running. Move small pieces into different rooms and
   backgrounds, include crowded rooms, partially hidden pieces, and empty rooms
   where board artwork or fire/malfunction projections might cause false
   detections. Keep the full board visible and crop out anything private around
   the table.
2. **Save raw camera photos.** With TT-Beamer and your camera running, open
   `http://127.0.0.1:4173/api/camera/latest.jpg` on the server PC (adjust the
   port if you changed it), save the JPEG, rearrange pieces, and reload for the
   next shot. This saves the clean camera image with projected effects visible
   and without detection overlays.
3. **Draw boxes around physical pieces.** Draw a tight rectangle around every
   visible physical piece in a supported class (miniatures, cardboard pieces,
   tokens, dice, doors, and track markers). Leave printed board artwork and
   projected animations unlabeled as background — an empty board with zero boxes
   is also useful. Export as **COCO 1.0** matching the class names and IDs in
   the sample archive:
   [CVAT COCO export guide](https://docs.cvat.ai/docs/manual/advanced/formats/format-coco/) ·
   [Example COCO archive](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/blob/main/sources/valid.zip)
4. **Group by physical layout and zip.** Give each image entry in
   `_annotations.coco.json` a `scene_group` name (for example
   `your-setup-nemesis-b-01`). Photos of the exact same piece layout under
   different lighting or projections should share the same `scene_group` so they
   stay together when splitting training and test sets. Put
   `_annotations.coco.json` and the images into a `.zip` file with matching
   paths (such as `images/scene-01.jpg`) and give the ZIP a descriptive name
   like `nemesis-b-side-light-crowded.zip`.
5. **Open a dataset pull request.** Upload the ZIP using the Hugging Face CLI
   (replace the filename and message with yours). The command prints a link to
   your pull request — add a short note there about your board side, camera
   position, lighting, active projections, and any boxes you were unsure about.
   [Hugging Face upload guide](https://huggingface.co/docs/huggingface_hub/guides/upload#upload-from-the-cli) ·
   [Dataset pull requests](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/discussions)

```bash
python -m pip install -U huggingface_hub
hf auth login
hf upload McFredward/tt-beamer-nemesis-board-vision \
  ./nemesis-b-side-light-crowded.zip \
  expansion/candidate/nemesis-b-side-light-crowded.zip \
  --repo-type dataset --create-pr \
  --commit-message "Add side-lit Nemesis B scenes with overlapping tokens"
```

### Get help from an AI coding agent

If you use an AI coding agent, hand it this guide and your folder of camera
photos with a prompt like:

> Help me contribute these board-camera images to the TT-Beamer Nemesis dataset.
> Follow `docs/BOARD-VISION.md`. Help me choose distinct shots and set up a COCO
> labeling tool. Ask me about pieces you can't identify from the images. Use
> the dataset's existing classes and group frames by physical layout. Check my
> boxes and file paths, then prepare the ZIP and show me the Hugging Face pull
> request command so I can review and upload it.

---

## Advanced: fine-tune EdgeCrafter ECDet-M

> **For ML / GPU users only.** Normal users do not need this section.

This example uses the released COCO training snapshot and starts from the
upstream ECDet-M PyTorch checkpoint (TT-Beamer ships its runtime checkpoint as
ONNX). Commands assume Bash and a CUDA GPU workstation.
[Pinned EdgeCrafter source](https://github.com/Intellindust-AI-Lab/EdgeCrafter/tree/d8752b75c9beaecfcdd0e5cd207bae3b6946ae23/ecdetseg) ·
[EdgeCrafter license](https://github.com/Intellindust-AI-Lab/EdgeCrafter/blob/d8752b75c9beaecfcdd0e5cd207bae3b6946ae23/LICENSE.md)

### Download and prepare the COCO snapshot

Run this from a scratch directory with `hf`, `unzip`, and Python installed. The
snapshot is about 785 MB and contains tiles and source images. Use `valid` for
model selection and keep `test` and `holdout` for final evaluation. When making
new splits, keep all images and tiles from one `scene_group` in the same split.
[Snapshot format and split notes](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision)

```bash
hf download McFredward/tt-beamer-nemesis-board-vision \
  --repo-type dataset --revision e9f6f0d447cf46e34fa54f86b37f5820e5334348 \
  --include 'training-snapshot/*.zip' --local-dir ./nemesis-data
for split in train valid test holdout; do
  unzip -q "nemesis-data/training-snapshot/$split.zip" -d "nemesis-data/$split"
done
```

COCO categories in this pinned base snapshot run from 1 through 18 (newer
runtime checkpoints extend this to 24 classes — see `config/camera-models.json`
for the current class list). EdgeCrafter reads custom category IDs directly when
COCO remapping is disabled; write zero-based copies for training:

```bash
python - <<'PY'
import json
from pathlib import Path

for split in ("train", "valid", "test", "holdout"):
    source = Path("nemesis-data") / split / "_annotations.coco.json"
    data = json.loads(source.read_text(encoding="utf-8"))
    assert sorted(row["id"] for row in data["categories"]) == list(range(1, 19))
    for category in data["categories"]:
        category["id"] -= 1
    for annotation in data["annotations"]:
        annotation["category_id"] -= 1
    source.with_name("_annotations.edgecrafter.json").write_text(json.dumps(data), encoding="utf-8")
PY
```

### Train and evaluate

Use a fresh Python 3.11 environment with matching CUDA builds of PyTorch (2.6+)
and TorchVision ([PyTorch install guide](https://pytorch.org/get-started/locally/)):

```bash
TTB_DATA="$(cd nemesis-data && pwd)"
git clone https://github.com/Intellindust-AI-Lab/EdgeCrafter.git
cd EdgeCrafter
git checkout d8752b75c9beaecfcdd0e5cd207bae3b6946ae23
cd ecdetseg
python -m pip install numpy scipy PyYAML pycocotools tensorboard calflops transformers tabulate
curl --fail --location --output ecdet_m.pth \
  https://github.com/capsule2077/edgecrafter/releases/download/edgecrafterv1/ecdet_m.pth

python train.py -c configs/ecdet/ecdet_m.yml -t ecdet_m.pth -d cuda:0 \
  --use-amp --seed 73 --output-dir outputs/nemesis \
  -u num_classes=18 remap_mscoco_category=false sync_bn=false \
  epochs=20 flat_epoch=8 no_aug_epoch=2 warmup_iter=120 optimizer.lr=0.0002 \
  train_dataloader.total_batch_size=4 val_dataloader.total_batch_size=4 \
  train_dataloader.num_workers=2 val_dataloader.num_workers=2 \
  train_dataloader.dataset.transforms.mosaic_epoch=12 \
  train_dataloader.dataset.transforms.stop_epoch=18 \
  train_dataloader.collate_fn.mixup_epoch=0 \
  "train_dataloader.dataset.img_folder=$TTB_DATA/train" \
  "train_dataloader.dataset.ann_file=$TTB_DATA/train/_annotations.edgecrafter.json" \
  "val_dataloader.dataset.img_folder=$TTB_DATA/valid" \
  "val_dataloader.dataset.ann_file=$TTB_DATA/valid/_annotations.edgecrafter.json"
```

The trainer saves `outputs/nemesis/best.pth` based on validation. Lower batch
size if your GPU runs out of memory. To score `holdout`:

```bash
python train.py -c configs/ecdet/ecdet_m.yml -r outputs/nemesis/best.pth \
  -d cuda:0 --test-only \
  -u num_classes=18 remap_mscoco_category=false \
  val_dataloader.total_batch_size=4 val_dataloader.num_workers=2 \
  "val_dataloader.dataset.img_folder=$TTB_DATA/holdout" \
  "val_dataloader.dataset.ann_file=$TTB_DATA/holdout/_annotations.edgecrafter.json"
```

When sharing training results, include the dataset revision, split, config,
seed, COCO AP, and examples of errors that would wrongly trigger or stop an
effect.
