# Nemesis board vision

This guide is optional. The TT-Beamer launcher prepares the published runtime model for play. You can contribute labeled scenes independently or use the public dataset to fine-tune a detector. [Dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision) · [TT-Beamer checkpoint metadata](../config/camera-models.json)

## Submit labeled camera scenes

You'll need either side of the original Nemesis or Nemesis: Lockdown board, a camera that can see the
whole board from your usual play angle, a labeling tool that exports COCO, and a
Hugging Face account to submit the files. A few distinct layouts from a different
table or camera angle can already help.

Check [TT-Beamer checkpoint metadata](../config/camera-models.json) for the current
24-class list (covering original Nemesis pieces, Lockdown power/alert/self-destruct
markers, and red `damage-cube` tokens).

1. **Capture a few layouts.** Try a mix of bright and dim light, with and without
   projected effects. Move small pieces into different rooms and backgrounds.
   Include crowded rooms, partial occlusions, and empty rooms where the board
   art or an effect could be mistaken for a piece. Keep the whole board in view
   and crop out private material around it.
2. **Save the raw images.** With TT-Beamer and its camera running, open
   `http://127.0.0.1:4173/api/camera/latest.jpg` on the server PC, save the JPEG,
   and reload for the next shot. Use your server's port if it differs. These
   images show what the camera sees, including projected effects, without the
   model's overlay.
3. **Label what is physically on the board.** Draw a tight box around each
   visible piece in a supported class, including miniatures, cardboard pieces,
   tokens, dice, doors, and track markers. Leave board art and projections as
   background. An empty board is a valid image with zero boxes. COCO stores the
   image list, class names and IDs, and boxes as `[x, y, width, height]` in the
   saved image's pixels. In CVAT, for example, add the class names from the
   sample archive as labels and export as **COCO 1.0**. Match the exported class
   IDs to the sample archive by name.
   [CVAT COCO export](https://docs.cvat.ai/docs/manual/advanced/formats/format-coco/) · [Example COCO archive](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/blob/main/sources/valid.zip)
4. **Group and package the images.** Give each COCO image entry a `scene_group`,
   such as `your-setup-nemesis-b-01`. Give images of the same physical layout the
   same group even if the light, projection, or crop changed. This keeps closely
   related shots together when we split data for training and evaluation. Put
   `_annotations.coco.json` and the images into a ZIP, with each image at the
   path listed in its `file_name`, such as `images/scene-01.jpg`. Pick a unique
   name that describes your setup, such as `nemesis-b-side-light-crowded.zip`.
5. **Open a dataset pull request.** Run the commands below, replacing the ZIP
   name and commit message with yours. The upload prints your PR link. In the PR
   description, note the board side, camera position, lighting, active
   projections, and which errors or pieces you captured. Flag any boxes you
   were unsure about. [Hugging Face CLI upload guide](https://huggingface.co/docs/huggingface_hub/guides/upload#upload-from-the-cli) · [Dataset pull requests](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/discussions)

```bash
python -m pip install -U huggingface_hub
hf auth login
hf upload McFredward/tt-beamer-nemesis-board-vision \
  ./nemesis-b-side-light-crowded.zip \
  expansion/candidate/nemesis-b-side-light-crowded.zip \
  --repo-type dataset --create-pr \
  --commit-message "Add side-lit Nemesis B scenes with overlapping tokens"
```

### Get help from a coding agent

If you use a coding agent, give it this guide and the folder with your camera
images. You can start with this prompt.

> Help me contribute these board-camera images to the TT-Beamer Nemesis dataset.
> Follow `docs/BOARD-VISION.md`. Help me choose distinct shots and set up a COCO
> labeling tool. Ask me about pieces you can't identify from the images. Use
> the dataset's existing classes and group frames by physical layout. Check my
> boxes and file paths, then prepare the ZIP and show me the Hugging Face pull
> request command so I can review and upload it.

## Fine-tune EdgeCrafter ECDet-M

This example uses the released COCO training snapshot and starts from the upstream ECDet-M PyTorch checkpoint. TT-Beamer distributes its runtime checkpoint as ONNX. The commands below use Bash and a CUDA-enabled PyTorch environment on a GPU workstation. Follow the upstream setup for your hardware and the EdgeCrafter model license. [Pinned EdgeCrafter source](https://github.com/Intellindust-AI-Lab/EdgeCrafter/tree/d8752b75c9beaecfcdd0e5cd207bae3b6946ae23/ecdetseg) · [EdgeCrafter license](https://github.com/Intellindust-AI-Lab/EdgeCrafter/blob/d8752b75c9beaecfcdd0e5cd207bae3b6946ae23/LICENSE.md)

### Download and prepare the COCO snapshot

Run this from a scratch directory with `hf`, `unzip`, and Python installed. The snapshot contains tiles and source images and is about 785 MB. `valid` is for model selection. Keep `test` and `holdout` for final evaluation. The archive index records checksums, and `strict_scene_holdout` identifies the more independent holdout images. For new splits, keep all images and tiles from one `scene_group` in the same split. [Snapshot format and split notes](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision)

```bash
hf download McFredward/tt-beamer-nemesis-board-vision \
  --repo-type dataset --revision e9f6f0d447cf46e34fa54f86b37f5820e5334348 \
  --include 'training-snapshot/*.zip' --local-dir ./nemesis-data
for split in train valid test holdout; do
  unzip -q "nemesis-data/training-snapshot/$split.zip" -d "nemesis-data/$split"
done
```

COCO categories in this pinned base snapshot run from 1 through 18 (newer development checkpoints extend this to 24 classes — see `config/camera-models.json` for the latest class list). EdgeCrafter reads custom category IDs directly when its COCO remapping is disabled. Write zero-based copies of the annotation files for the trainer.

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

### Train and compare

Use a fresh Python 3.11 environment with matching CUDA builds of PyTorch (2.6 or newer) and TorchVision. [PyTorch installation instructions](https://pytorch.org/get-started/locally/)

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

The trainer saves `outputs/nemesis/best.pth` based on validation. Reduce batch size if your GPU runs out of memory. For a held-out score, run the evaluator separately on each evaluation split. For example, to evaluate `holdout` run:

```bash
python train.py -c configs/ecdet/ecdet_m.yml -r outputs/nemesis/best.pth \
  -d cuda:0 --test-only \
  -u num_classes=18 remap_mscoco_category=false \
  val_dataloader.total_batch_size=4 val_dataloader.num_workers=2 \
  "val_dataloader.dataset.img_folder=$TTB_DATA/holdout" \
  "val_dataloader.dataset.ann_file=$TTB_DATA/holdout/_annotations.edgecrafter.json"
```

When sharing results, include the dataset revision, split, config, seed, COCO AP, and examples of errors that would wrongly start or stop an effect. Check small pieces, glare, occlusions, and the classes the new scenes were intended to improve.
