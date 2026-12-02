# Nemesis board vision

This guide is optional. The TT-Beamer launcher prepares the published runtime model for play. You can contribute labeled scenes independently or use the public dataset to fine-tune a detector. [Dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision) · [TT-Beamer checkpoint metadata](../config/camera-models.json)

## Submit labeled camera scenes

1. Record a few distinct layouts on either original Nemesis board side. Useful examples include dim or uneven light, projected effects, partly hidden pieces, crowded rooms, and empty rooms with convincing printed or projected lookalikes. Include the board in the frame and crop out unrelated private material.
2. Use a COCO-capable annotation tool and export tight boxes for every visible game piece from the dataset taxonomy. The dataset includes miniatures, cardboard variants, tokens, dice, doors, and track markers. Keep printed graphics and projected effects as background. For an empty scene, include the image entry with no object annotations.
3. Add a `scene_group` to each COCO image entry. Use the same group for frames of the same physical layout, even when you change the ambient light, projected effects, or crop. Keep original pixel coordinates for each image, using COCO `[x, y, width, height]` boxes. Use the category IDs and names from an existing archive as your template. Mention any uncertain annotations in the PR description.
4. Pack the images plus `_annotations.coco.json` into a ZIP at the paths used by `file_name`. Keep the archive self-contained. Name it for the board and setup, for example `nemesis-b-side-light-crowded.zip`. Follow the existing `expansion/candidate/` layout. [Dataset card and archive index](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/blob/main/index.json)

With the Hugging Face CLI installed, sign in and open a PR for the archive. Replace the filename and commit message with yours. The command prints the PR link. In the PR, note the board side, lighting, active projections, and the pieces or errors the scene covers. [Hugging Face CLI upload guide](https://huggingface.co/docs/huggingface_hub/guides/upload#upload-from-the-cli) · [Dataset pull requests](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision/discussions)

```bash
python -m pip install -U huggingface_hub
hf auth login
hf upload McFredward/tt-beamer-nemesis-board-vision \
  ./nemesis-b-side-light-crowded.zip \
  expansion/candidate/nemesis-b-side-light-crowded.zip \
  --repo-type dataset --create-pr \
  --commit-message "Add side-lit Nemesis B scenes with overlapping tokens"
```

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

COCO categories in this snapshot run from 1 through 18. EdgeCrafter reads custom category IDs directly when its COCO remapping is disabled. Write zero-based copies of the annotation files for the trainer.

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
