# SongDNA

SongDNA finds music that sounds similar across regions and collections, using the audio itself. It compares traditional sound features with two pretrained models, MERT and CLAP, and checks their recommendations against human similarity ratings.

[Try the web app](https://songdna-listen.rounakbanik.chatgpt.site) · [Read the report](output/pdf/songdna_report.pdf)

The repository contains **eight project notebooks (`01`–`08`)**, plus [`00_environment.ipynb`](00_environment.ipynb) for installing packages. Other main folders are:

- [`app/`](app/): the music discovery web app. See its [README](app/README.md) for setup and usage.
- [`report/`](report/): the IEEE-format report's LaTeX source and figure.
- [`data/`](data/): datasets, prepared audio, and cached features and model outputs.
- [`output/`](output/): generated files, including the report PDF.

Read the notebooks in numerical order. MERT and CLAP are used with their existing pretrained weights; neither is trained or fine-tuned in this project.

1. **[01_data.ipynb](01_data.ipynb)** — Downloads the NHS2 vocal recordings and selects a 200-recording discovery library spanning 39 regions. Also loads CCMSim, a separate benchmark containing human ratings of how similar pairs of recordings sound.

2. **[02_audio_processing.ipynb](02_audio_processing.ipynb)** — Converts clips to a single audio channel, keeps ten seconds, and prepares the sample rates needed by each method. Saves the processed audio and shows example waveforms and spectrograms.

3. **[03_acoustic_baseline.ipynb](03_acoustic_baseline.ipynb)** — Summarizes each clip's tone quality (timbre), pitch content, and rhythm as 131 numerical features. Compares these features to recommend similar recordings, providing a simple baseline for the neural models.

4. **[04_mert.ipynb](04_mert.ipynb)** — Introduces MERT, a pretrained model for understanding music from audio. Each clip goes in as two five-second segments and becomes one **768-number embedding**: a numerical summary of the recording. Comparing these embeddings produces recommendations, which are compared with the acoustic baseline.

5. **[05_clap.ipynb](05_clap.ipynb)** — Introduces CLAP, a model trained to connect audio with text descriptions. Here, only its audio side is used: a ten-second clip becomes a **512-number embedding**. The notebook uses these embeddings to find similar recordings and compares the recommendations with MERT and the baseline.

6. **[06_score_fusion.ipynb](06_score_fusion.ipynb)** — Puts the three methods' similarity scores on a common scale and combines them. The main hybrid uses **20% acoustic features, 50% MERT, and 30% CLAP**. Compares the resulting recommendations and shows how each method contributes.

7. **[07_ccmsim_representations.ipynb](07_ccmsim_representations.ipynb)** — Applies the same three methods to 200 available CCMSim recordings, using their rated 20-second excerpts. Saves similarity scores for 197 human-rated pairs so the methods can be evaluated on the same examples.

8. **[08_final_evaluation.ipynb](08_final_evaluation.ipynb)** — Checks how well each method's rankings agree with human ratings. Measures whether combining methods helps and examines a listening example where MERT and CLAP disagree.

## Download the data

Use Python 3.11 or 3.12, with FFmpeg installed. The Lyra download also requires Node.js; both `ffmpeg` and `node` must be available on your PATH. From the repository root:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt -r requirements-acquisition.txt
```

### NHS2

Run all cells in [01_data.ipynb](01_data.ipynb) from the repository root. It downloads `NHS2-metadata.csv` and `NHS2-songs.zip` from [NHS2 v5 on Zenodo](https://zenodo.org/records/15725182), extracts all 1,007 clips into `data/raw/nhs2/audio/`, and saves the 200-recording selection in `data/processed/`. Existing downloads are reused.

### CCMSim

Notebook `01` also downloads the ratings and audio mapping from a fixed version of [CCMSim](https://github.com/pxaris/CCMSim) into `data/raw/ccmsim/`. After running it, fetch the available audio with:

```sh
python scripts/fetch_ccmsim_open_audio.py
python scripts/fetch_ccmsim_lyra_clips.py --node "$(command -v node)"
```

The first script retrieves the needed recordings from FMA, MagnaTagATune, Arab-Andalusian, and the open Carnatic and Hindustani Saraga collections, saving them under `data/raw/ccmsim/audio/`. The second retrieves Lyra's rated 20-second excerpts into `data/raw/ccmsim/rated_clips/lyra/`.

The evaluation file lists are included as `data/processed/ccmsim_eval_audio_manifest.csv` and `data/processed/ccmsim_available_ratings.csv`. They describe the **200 recordings and 197 rated pairs** used in the report. Some other source recordings require research access or are unavailable; download availability can change, so exact reproduction requires all files listed in the evaluation manifest.

Complete notebooks `02`–`06`, then run `07` and `08` to prepare and evaluate the CCMSim representations. Raw audio and generated caches are not included in Git.
